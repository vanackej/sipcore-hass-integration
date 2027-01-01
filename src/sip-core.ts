import { C as JsSIPConstants, UA, WebSocketInterface } from "jssip/lib/JsSIP";
import { RTCSessionEvent, CallOptions } from "jssip/lib/UA";
import { EndEvent, PeerConnectionEvent, IncomingEvent, IceCandidateEvent, RTCSession } from "jssip/lib/RTCSession";
import pjson from "../package.json";

const version = pjson.version;

console.info(
    `%c SIP-CORE %c ${version} `,
    "color: white; background: dodgerblue; font-weight: 700;",
    "color: dodgerblue; background: white; font-weight: 700;",
);

/** Enum representing the various states of a SIP call */
export enum CALLSTATE {
    IDLE = "idle",
    INCOMING = "incoming",
    OUTGOING = "outgoing",
    CONNECTING = "connecting",
    CONNECTED = "connected",
}

/** Enum representing the kind of audio device */
export enum AUDIO_DEVICE_KIND {
    INPUT = "audioinput",
    OUTPUT = "audiooutput",
}

/** How long the server has to answer before the connection is considered lost */
const PROBE_TIMEOUT_MS = 5000;

/** How long an autocall waits for the connection before giving up */
const AUTOCALL_TIMEOUT_MS = 15000;

/** Delay before retry number `attempt`, in ms: 5 s, doubled each time, up to `max` */
function retryDelay(attempt: number, max: number = 60000): number {
    return Math.min(5000 * 2 ** attempt, max);
}

/** Mapping of a Home Assistant username to a SIP user */
export interface User {
    ha_username: string;
    display_name: string;
    extension: string;
    password: string;
    /** Optional per-user override for global `auto_answer` */
    auto_answer?: boolean;
}

export interface ICEConfig extends RTCConfiguration {
    /** Timeout in milliseconds for ICE gathering */
    iceGatheringTimeout?: number;
}

/** Configuration for SIP Core */
export interface SIPCoreConfig {
    ice_config: ICEConfig;
    backup_user: User;
    users: User[];
    /** URL for incoming call ringtone */
    incomingRingtoneUrl: string;
    /** URL for outgoing call ringtone */
    outgoingRingtoneUrl: string;
    /**
     * How eagerly the browser should fetch the ringtones, mapped onto the
     * `preload` attribute of the underlying audio elements.
     *
     * SIP Core loads on every Home Assistant page, so with the default
     * `"auto"` both ringtones are downloaded on every page load whether or
     * not a call happens. Set to `"none"` to defer the download until a
     * ringtone actually plays — at the cost of a short delay before the
     * first ring, since the file is then fetched on demand.
     *
     * Omit for the previous behaviour.
     *
     * @defaultValue "auto"
     */
    ringtone_preload?: "auto" | "metadata" | "none";
    /** Output configuration */
    out: String;
    auto_answer: boolean;
    /**
     * When `true`, automatically answer incoming calls that include standard
     * intercom/paging SIP headers (`Call-Info` with `answer-after=0`,
     * `Alert-Info` with `auto-answer`/`intercom`, or RFC 5373
     * `Answer-Mode: Auto`). Disabled by default so untrusted callers cannot
     * force auto-answer unless explicitly opted in.
     *
     * @defaultValue false
     */
    auto_answer_headers?: boolean;
    popup_config: Object | null;
    popup_override_component: string | null;
    /**
     * Whether to use video in SIP calls.
     * @experimental
     */
    sip_video: boolean;
    pbx_server: string;
    /**
     * Custom WebSocket URL to use when ingress is not setup
     *
     * @example
     * "wss://sip.example.com/ws"
     */
    custom_wss_url: string;
}

/**
 * Main class for SIP Core functionality.
 * Handles SIP registration, call management, and audio device management.
 */
export class SIPCore {
    /**
     * The JSSIP User Agent instance
     * @see {@link https://jssip.net/documentation/3.1.x/api/ua/}
     */
    public ua: UA | undefined;

    /**
     * The current RTC session, if available
     * @see {@link https://jssip.net/documentation/3.1.x/api/session/}
     */
    public RTCSession: RTCSession | null = null;

    public version: string = version;
    /** The SIP account of the logged-in user. `undefined` if they have none */
    public user: User | undefined;
    public config!: SIPCoreConfig;

    private heartBeatHandle: ReturnType<typeof setInterval> | null = null;
    private heartBeatIntervalMs: number = 30000;

    private callTimerHandle: ReturnType<typeof setInterval> | null = null;

    /** Whether the caller of the current incoming call offers video */
    private incomingVideoOffered: boolean = false;

    private startState: "stopped" | "starting" | "started" = "stopped";
    private startAttempts: number = 0;
    private startRetryTimeout: ReturnType<typeof setTimeout> | null = null;

    private wssUrl!: string;
    /**
     * Stream of the microphone picked in the settings. JsSIP only stops the
     * streams it opened itself, so this one has to be stopped here.
     */
    private micStream: MediaStream | undefined;
    /** Whether a call is being started or answered, to ignore a second tap */
    private preparingCall: boolean = false;
    private iceCandidateTimeout: ReturnType<typeof setTimeout> | null = null;
    private connectionCheck: Promise<void> | null = null;
    private registerAttempts: number = 0;
    private ingressSession: string | null = null;
    /** Slug of the Asterisk add-on, used for the per-add-on ingress commands (HA 2026.12+) */
    private asteriskSlug: string | null = null;
    private ingressKeepAliveHandle: ReturnType<typeof setInterval> | null = null;

    public remoteAudioStream: MediaStream | null = null;
    public remoteVideoStream: MediaStream | null = null;

    public incomingAudio: HTMLAudioElement | null = null;
    public outgoingAudio: HTMLAudioElement | null = null;

    private _hass: any;

    /**
     * The live `hass` object.
     *
     * `home-assistant` receives a brand new `hass` object on every state
     * update, but this singleton lives outside the element tree - it is
     * instantiated by a frontend module, so Home Assistant never hands it a
     * fresh one. The snapshot taken in the constructor therefore ages: its
     * `states` keep the `camera_proxy` token that was current at page load
     * (it rotates every 5 minutes, so the call popup ends up embedding a
     * token that no longer validates and the camera image 403s), and its
     * `auth.data` is only refreshed when something asks for it.
     *
     * Look the live object up on each access instead of caching it. The
     * setter is kept so that the property stays assignable for anything that
     * already writes to it.
     */
    get hass(): any {
        const homeAssistant = document.querySelector("home-assistant") as any;
        return homeAssistant?.hass ?? this._hass;
    }

    set hass(hass: any) {
        this._hass = hass;
    }

    constructor() {
        // Get hass instance
        const homeAssistant = document.querySelector("home-assistant");
        if (!homeAssistant) {
            throw new Error("Home Assistant element not found");
        }
        this._hass = (homeAssistant as any).hass;

        // Bind event handlers
        this.handleRemoteTrackEvent = this.handleRemoteTrackEvent.bind(this);
        this.handleIceGatheringStateChangeEvent = this.handleIceGatheringStateChangeEvent.bind(this);
    }

    /** Returns the remote extension. Returns `null` if not in a call */
    get remoteExtension(): string | null {
        return this.RTCSession?.remote_identity.uri.user || null;
    }

    /** Returns the remote display name if available, otherwise the extension. Returns `null` if not in a call */
    get remoteName(): string | null {
        return this.RTCSession?.remote_identity.display_name || this.RTCSession?.remote_identity.uri.user || null;
    }

    get registered(): boolean {
        return this.ua?.isRegistered() ?? false;
    }

    private async fetchWSSUrl(): Promise<string> {
        if (this.config.custom_wss_url) {
            console.debug("Using custom WSS URL:", this.config.custom_wss_url);
            return this.config.custom_wss_url;
        }

        // async fetch ingress entry
        try {
            const resp = await this.hass.fetchWithAuth("/api/sip-core/asterisk-ingress", {
                method: "GET",
            });
            if (resp.ok) {
                const data = await resp.json();
                this.asteriskSlug = data.slug ?? null;
                const wssProtocol = window.location.protocol == "https:" ? "wss" : "ws";
                console.debug("Ingress entry fetched:", data.ingress_entry);
                return `${wssProtocol}://${window.location.host}${data.ingress_entry}/ws`;
            } else {
                throw new Error(`Failed to fetch ingress entry: ${resp.statusText}`);
            }
        } catch (error) {
            console.error("Error fetching ingress entry:", error);
            throw new Error("No ingress entry or custom WSS URL provided");
        }
    }

    /**
     * Returns whether the camera can be used.
     *
     * Requesting audio and video together fails completely when only the
     * camera is missing, denied or in use, and that would end the call.
     */
    private async isCameraAvailable(): Promise<boolean> {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ video: true });
            stream.getTracks().forEach((track) => track.stop());
            return true;
        } catch (err) {
            console.warn(`Camera not available, not sending video: ${err}`);
            return false;
        }
    }

    private async callOptions(videoOffered: boolean = true): Promise<CallOptions> {
        const sendVideo = this.config.sip_video && videoOffered && (await this.isCameraAvailable());

        this.releaseMicrophone();
        if (this.AudioInputId !== null) {
            console.debug(`Using audio input device: ${this.AudioInputId}`);
            try {
                this.micStream = await navigator.mediaDevices.getUserMedia({
                    audio: {
                        deviceId: { exact: this.AudioInputId },
                    },
                    video: sendVideo,
                });
            } catch (err) {
                console.error(`Error getting audio input: ${err}`);
            }
        }

        if (this.AudioOutputId !== null) {
            console.debug(`Using audio output device: ${this.AudioOutputId}`);
            let audioElement = document.getElementById("remoteAudio") as any;
            try {
                await audioElement.setSinkId(this.AudioOutputId);
            } catch (err) {
                console.error(`Error setting audio output: ${err}`);
            }
        }

        const rtcOfferAnswerConstraints: RTCOfferOptions = {
            offerToReceiveAudio: true,
            offerToReceiveVideo: this.config.sip_video,
        };

        return {
            mediaConstraints: {
                audio: true,
                video: sendVideo,
            },
            mediaStream: this.micStream,
            rtcOfferConstraints: rtcOfferAnswerConstraints,
            rtcAnswerConstraints: rtcOfferAnswerConstraints,
            pcConfig: this.config.ice_config,
        };
    }

    private releaseMicrophone() {
        this.micStream?.getTracks().forEach((track) => track.stop());
        this.micStream = undefined;
    }

    get callState(): CALLSTATE {
        if (this.RTCSession?.isEstablished()) {
            return CALLSTATE.CONNECTED;
        } else if (this.RTCSession?.connection?.connectionState === "connecting") {
            return CALLSTATE.CONNECTING;
        } else if (this.RTCSession?.isInProgress()) {
            return this.RTCSession?.direction === "incoming" ? CALLSTATE.INCOMING : CALLSTATE.OUTGOING;
        }
        return CALLSTATE.IDLE;
    }

    /** Returns call duration in format `0:00` */
    get callDuration(): string {
        if (this.RTCSession?.start_time) {
            var delta = Math.floor((Date.now() - this.RTCSession.start_time.getTime()) / 1000);
            var minutes = Math.floor(delta / 60);
            var seconds = delta % 60;
            return `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;
        }
        return "0:00";
    }

    get AudioOutputId(): string | null {
        return localStorage.getItem("sipcore-audio-output");
    }

    set AudioOutputId(deviceId: string | null) {
        if (deviceId === null) {
            localStorage.removeItem("sipcore-audio-output");
        } else {
            localStorage.setItem("sipcore-audio-output", deviceId);
        }
        console.debug(`Audio output set to ${deviceId}`);
    }

    get AudioInputId(): string | null {
        return localStorage.getItem("sipcore-audio-input");
    }

    set AudioInputId(deviceId: string | null) {
        if (deviceId === null) {
            localStorage.removeItem("sipcore-audio-input");
        } else {
            localStorage.setItem("sipcore-audio-input", deviceId);
        }
        console.debug(`Audio input set to ${deviceId}`);
    }

    private async setupAudio() {
        const ALLOWED_PRELOAD = ["auto", "metadata", "none"];
        let preload = this.config.ringtone_preload ?? "auto";
        if (!ALLOWED_PRELOAD.includes(preload)) {
            console.warn(`Invalid ringtone_preload "${preload}", falling back to "auto". Expected one of: ${ALLOWED_PRELOAD.join(", ")}.`);
            preload = "auto";
        }

        // preload must be set before src: assigning src queues the resource
        // selection algorithm, and a later preload change would not be applied.
        this.incomingAudio = new Audio();
        this.incomingAudio.preload = preload;
        this.incomingAudio.src = this.config.incomingRingtoneUrl;

        this.outgoingAudio = new Audio();
        this.outgoingAudio.preload = preload;
        this.outgoingAudio.src = this.config.outgoingRingtoneUrl;

        this.incomingAudio.loop = true;
        this.outgoingAudio.loop = true;

        let audioElement = document.createElement("audio") as any;
        audioElement.id = "remoteAudio";
        audioElement.autoplay = true;
        audioElement.style.display = "none";
        document.body.appendChild(audioElement);
    }

    private setupPopup() {
        let POPUP_COMPONENT = this.config.popup_override_component || "sip-call-dialog";
        if (document.getElementsByTagName(POPUP_COMPONENT).length < 1) {
            document.body.appendChild(document.createElement(POPUP_COMPONENT));
        }
    }

    /**
     * Checks the connection whenever it is likely to have been lost: the page
     * becomes visible again (browsers suspend the timers and sockets of a
     * hidden page), the device changes network, or Home Assistant is back.
     */
    private setupRecovery() {
        const recover = () => {
            if (this.startState === "stopped") this.start();
            else this.checkConnection();
        };
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") recover();
        });
        window.addEventListener("online", recover);
        (navigator as any).connection?.addEventListener?.("change", recover);
        this.hass.connection?.addEventListener("ready", recover);
    }

    /** Makes sure calls can come in, and reconnects if they cannot */
    private checkConnection(): Promise<void> {
        this.connectionCheck ??= this.runConnectionCheck()
            .catch((error) => console.error("SIP Core: connection check failed:", error))
            .finally(() => {
                this.connectionCheck = null;
            });
        return this.connectionCheck;
    }

    private async runConnectionCheck(): Promise<void> {
        const ua = this.ua;
        if (!ua || this.RTCSession !== null) return; // never interrupt an active call

        if (ua.isRegistered()) {
            // Only what was last known: a socket can be dead without a close
            // event, for example after switching from Wi-Fi to mobile data.
            if (await this.isServerAnswering(ua)) return;
        } else {
            // JsSIP reconnects on its own, give it a chance first
            await new Promise((resolve) => setTimeout(resolve, 4000));
            if (ua.isRegistered()) return;
        }
        if (ua !== this.ua || this.RTCSession !== null || this.preparingCall) return;

        console.warn("SIP Core: connection lost, reconnecting...");
        if (!this.config.custom_wss_url) {
            // The ingress session expires while the page is suspended
            await this.ensureHassioSession().catch((error) => {
                console.error("SIP Core: failed to refresh ingress session:", error);
            });
        }
        if (ua !== this.ua || this.RTCSession !== null || this.preparingCall || !this.user) return;
        this.stopHeartbeat();
        this.ua = this.setupUA(this.user);
        ua.stop();
        this.ua.start();
        this.triggerUpdate();
    }

    /** Sends a SIP OPTIONS request. Any answer, even an error, proves the connection works */
    private isServerAnswering(ua: UA): Promise<boolean> {
        return new Promise((resolve) => {
            const timeout = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS);
            const done = (answering: boolean) => {
                clearTimeout(timeout);
                resolve(answering);
            };
            try {
                // Missing from JsSIP's type declarations
                (ua as any).sendOptions((ua as any).configuration.uri.toString(), undefined, {
                    eventHandlers: {
                        succeeded: () => done(true),
                        failed: (e: { response?: unknown }) => done(Boolean(e.response)),
                    },
                });
            } catch (error) {
                console.warn("SIP Core: could not check the connection:", error);
                done(false);
            }
        });
    }

    private startHeartbeat() {
        this.stopHeartbeat();
        this.heartBeatHandle = setInterval(() => this.checkConnection(), this.heartBeatIntervalMs);
    }

    private stopHeartbeat() {
        if (this.heartBeatHandle !== null) {
            clearInterval(this.heartBeatHandle);
            this.heartBeatHandle = null;
        }
    }

    private startCallTimer() {
        this.callTimerHandle = setInterval(() => {
            this.triggerUpdate();
        }, 1000);
    }

    private stopCallTimer() {
        if (this.callTimerHandle) {
            clearInterval(this.callTimerHandle);
            this.callTimerHandle = null;
        }
    }

    async init() {
        window.addEventListener("location-changed", () => {
            this.refreshConfig();
            this.handleAutocall();
        });
        this.setupRecovery();

        await this.start();
        this.handleAutocall();
    }

    /** Starts the call requested with `?call=<extension>` in the address, once */
    private async handleAutocall() {
        const url = new URL(window.location.href);
        const extension = url.searchParams.get("call");
        if (!extension) return;

        // Otherwise reloading the page, or coming back to it, would call again
        url.searchParams.delete("call");
        window.history.replaceState(window.history.state, "", url);

        // The link is often opened from a notification, on a phone that was
        // asleep: the last known registration may not be worth anything.
        await this.checkConnection();
        if (!(await this.waitForRegistration(AUTOCALL_TIMEOUT_MS))) {
            console.error(`Not registered, cannot autocall ${extension}.`);
            return;
        }
        console.info(`Autocalling ${extension}...`);
        await this.startCall(extension);
    }

    private waitForRegistration(timeoutMs: number): Promise<boolean> {
        if (this.registered) return Promise.resolve(true);
        return new Promise((resolve) => {
            const finish = () => {
                clearTimeout(timeout);
                window.removeEventListener("sipcore-update", onUpdate);
                resolve(this.registered);
            };
            const onUpdate = () => {
                if (this.registered) finish();
            };
            const timeout = setTimeout(finish, timeoutMs);
            window.addEventListener("sipcore-update", onUpdate);
        });
    }

    /**
     * Loads the configuration and connects. Retries on its own when it fails,
     * for example because the page was opened while Home Assistant was
     * restarting or before the phone had network: without that, no call would
     * ring until the page is reloaded.
     */
    private async start(): Promise<boolean> {
        if (this.startState !== "stopped") return this.startState === "started";
        this.startState = "starting";
        if (this.startRetryTimeout !== null) {
            clearTimeout(this.startRetryTimeout);
            this.startRetryTimeout = null;
        }
        try {
            this.config = await this.fetchConfig(this.hass);
            await this.connect();
            this.startState = "started";
            this.startAttempts = 0;
        } catch (error) {
            this.startState = "stopped";
            const delay = retryDelay(this.startAttempts++);
            console.error(`Error starting SIP Core, retrying in ${delay / 1000} s:`, error);
            this.startRetryTimeout = setTimeout(() => this.start(), delay);
        }
        this.triggerUpdate();
        return this.startState === "started";
    }

    private async refreshConfig() {
        if (this.startState === "stopped") this.start();
        if (this.startState !== "started") return;
        console.debug("View changed, refresh config...");
        const new_config = await this.fetchConfig(this.hass).catch(() => null);
        if (new_config === null) return; // already logged, keep the current one
        if (JSON.stringify(new_config) !== JSON.stringify(this.config)) {
            console.info("Configuration changed, reloading SIP Core...");
            this.ua?.stop();
            this.ua = undefined;
            this.startState = "stopped";
            await this.start();
        }
    }

    /** Connects the SIP account of the logged-in user, if they have one */
    private async connect(): Promise<void> {
        this.user = this.findUser();
        if (!this.user) {
            console.info(`No SIP user configured for Home Assistant user ${this.hass.user.name}, not connecting.`);
            this.ua = undefined;
            return;
        }
        console.debug(`Selected user: ${this.user.ha_username} (${this.user.extension})`);

        if (!this.incomingAudio) {
            await this.setupAudio();
        }
        this.wssUrl = await this.fetchWSSUrl();
        // A direct WSS endpoint does not use Supervisor ingress.  Avoid
        // requesting an ingress session in that case: non-admin kiosk users
        // are rightly denied the Supervisor API, and that denial used to
        // prevent the SIP user agent from starting at all.
        if (!this.config.custom_wss_url && (await this.createHassioSession())) {
            this.startIngressKeepAlive();
        }

        console.debug(`Connecting to ${this.wssUrl}...`);
        this.ua = this.setupUA(this.user);
        this.ua.start();
        if (this.config.popup_config !== null) {
            this.setupPopup();
        }
    }

    private findUser(): User | undefined {
        const currentUserId = this.hass.user.id;
        const currentUserName = this.hass.user.name;

        // 1. Check exact match by User ID
        let matchedUser = this.config.users?.find((user) => user.ha_username === currentUserId);

        // 2. Check match by User Name (if no ID match)
        if (!matchedUser) {
            matchedUser = this.config.users?.find((user) => user.ha_username === currentUserName);
        }

        if (!matchedUser && this.config.backup_user) {
            console.warn(`No matching SIP user found for Home Assistant user: ${currentUserName} (${currentUserId}). Using backup user.`);
            return this.config.backup_user;
        }
        return matchedUser;
    }

    private async fetchConfig(hass: any): Promise<SIPCoreConfig> {
        const resp = await hass.fetchWithAuth("/api/sip-core/config?t=" + Date.now(), {
            method: "GET",
        });
        if (resp.ok) {
            const config: SIPCoreConfig = await resp.json();
            console.debug("SIP-Core Config fetched:", config);
            return config;
        } else {
            console.error("No SIP-Core config found at /config/www/sip-config.json!");
            throw new Error(`Failed to fetch sip-config.json: ${resp.statusText}`);
        }
    }

    playIncomingRingtone(): void {
        if (this.incomingAudio) {
            this.incomingAudio.src = this.config.incomingRingtoneUrl;
            this.incomingAudio.play().catch((error) => {
                console.error("Incoming ringtone failed:", error);
            });
        }
    }

    stopIncomingRingtone(): void {
        if (this.incomingAudio) {
            this.incomingAudio.pause();
            this.incomingAudio.currentTime = 0;
            this.incomingAudio.src = "";
            this.incomingAudio.load();
        }
    }

    playOutgoingTone(): void {
        if (this.outgoingAudio) {
            this.outgoingAudio.src = this.config.outgoingRingtoneUrl;
            this.outgoingAudio.play().catch((error) => {
                console.error("Outgoing ringtone failed:", error);
            });
        }
    }

    stopOutgoingTone(): void {
        if (this.outgoingAudio) {
            this.outgoingAudio.pause();
            this.outgoingAudio.currentTime = 0;
            this.outgoingAudio.src = "";
            this.outgoingAudio.load();
        }
    }

    async answerCall() {
        if (this.callState !== CALLSTATE.INCOMING) {
            console.warn("Not in incoming call state. Cannot answer.");
            return;
        }
        if (this.preparingCall) return;
        this.preparingCall = true;
        try {
            const session = this.RTCSession;
            const options = await this.callOptions(this.incomingVideoOffered);
            // The caller may have hung up while the microphone was being opened
            if (!session || session !== this.RTCSession) {
                this.releaseMicrophone();
                return;
            }
            session.answer(options);
        } finally {
            this.preparingCall = false;
        }
        this.triggerUpdate();
    }

    async endCall() {
        this.RTCSession?.terminate();
        this.triggerUpdate();
    }

    async startCall(extension: string) {
        if (!this.ua) {
            console.warn(`Not connected, cannot call ${extension}.`);
            return;
        }
        if (this.RTCSession !== null) {
            console.warn(`Already in a call, cannot call ${extension}.`);
            return;
        }
        if (this.preparingCall) return;
        this.preparingCall = true;
        try {
            const options = await this.callOptions();
            this.ua.call(extension, options);
        } catch (error) {
            this.releaseMicrophone();
            throw error;
        } finally {
            this.preparingCall = false;
        }
    }

    /** Dispatches a `sipcore-update` event */
    triggerUpdate() {
        window.dispatchEvent(new Event("sipcore-update"));
    }

    private setupUA(user: User): UA {
        const socket = new WebSocketInterface(this.wssUrl);
        const ua = new UA({
            sockets: [socket],
            uri: `${user.extension}@${this.config.pbx_server || window.location.host}`,
            authorization_user: user.extension,
            display_name: user.display_name || user.ha_username,
            password: user.password,
            register: true,
        });

        // A UA that was replaced can still emit events while it closes
        const isCurrent = () => ua === this.ua;

        ua.on("registered", (e) => {
            if (!isCurrent()) return;
            console.info("Registered");
            this.registerAttempts = 0;
            this.startHeartbeat();
            this.triggerUpdate();
        });
        ua.on("unregistered", (e) => {
            if (!isCurrent()) return;
            console.warn("Unregistered");
            this.stopHeartbeat();
            this.triggerUpdate();
        });
        ua.on("registrationFailed", (e) => {
            if (!isCurrent()) return;
            console.error("Registration failed:", e);
            this.stopHeartbeat();
            this.triggerUpdate();

            // JsSIP only registers again when the socket reconnects, which it
            // handles itself. In the other cases nothing would ever retry.
            if (e.response) {
                // Refused, possibly for good (wrong password): retry less and less
                const delay = retryDelay(this.registerAttempts++, 300000);
                setTimeout(() => {
                    if (isCurrent() && !ua.isRegistered()) ua.register();
                }, delay);
            } else if (e.cause === JsSIPConstants.causes.REQUEST_TIMEOUT) {
                this.checkConnection();
            }
        });
        ua.on("newRTCSession", (e: RTCSessionEvent) => {
            console.debug(`New RTC Session: ${e.originator}`);

            if (this.RTCSession !== null) {
                console.debug("Terminating new RTC session");
                e.session.terminate();
                return;
            }
            this.RTCSession = e.session;

            e.session.on("failed", (e: EndEvent) => {
                console.warn("Call failed:", e);
                window.dispatchEvent(new Event("sipcore-call-ended"));
                this.RTCSession = null;
                this.remoteVideoStream = null;
                this.remoteAudioStream = null;
                this.releaseMicrophone();
                this.stopCallTimer();
                this.stopOutgoingTone();
                this.stopIncomingRingtone();
                this.triggerUpdate();
            });
            e.session.on("ended", (e: EndEvent) => {
                console.info("Call ended:", e);
                window.dispatchEvent(new Event("sipcore-call-ended"));
                this.RTCSession = null;
                this.remoteVideoStream = null;
                this.remoteAudioStream = null;
                this.releaseMicrophone();
                this.stopCallTimer();
                this.stopOutgoingTone();
                this.stopIncomingRingtone();
                this.triggerUpdate();
            });
            e.session.on("accepted", (e: IncomingEvent) => {
                console.info("Call accepted");
                this.startCallTimer();
                this.stopOutgoingTone();
                this.stopIncomingRingtone();
                this.triggerUpdate();
            });

            e.session.on("icecandidate", (e: IceCandidateEvent) => {
                console.debug("ICE candidate:", e.candidate?.candidate);
                if (this.iceCandidateTimeout != null) {
                    clearTimeout(this.iceCandidateTimeout);
                }

                this.iceCandidateTimeout = setTimeout(() => {
                    console.debug("ICE stopped gathering candidates due to timeout");
                    e.ready();
                }, this.config.ice_config.iceGatheringTimeout || 5000);
            });

            window.dispatchEvent(new Event("sipcore-call-started"));

            switch (e.session.direction) {
                case "incoming":
                    console.info("Incoming call");
                    this.incomingVideoOffered = /^m=video/m.test(e.request.body);
                    this.triggerUpdate();
                    this.playIncomingRingtone();

                    e.session.on("peerconnection", (e: PeerConnectionEvent) => {
                        console.debug("Incoming call peer connection established");

                        e.peerconnection.addEventListener("track", this.handleRemoteTrackEvent);
                        e.peerconnection.addEventListener(
                            "icegatheringstatechange",
                            this.handleIceGatheringStateChangeEvent,
                        );
                    });

                    if (this.shouldAutoAnswer(e.request)) {
                        console.info("Auto answering call...");
                        this.answerCall();
                    }
                    break;

                case "outgoing":
                    console.info("Outgoing call");
                    this.playOutgoingTone();
                    this.triggerUpdate();

                    e.session.connection.addEventListener("track", this.handleRemoteTrackEvent);
                    e.session.connection.addEventListener(
                        "icegatheringstatechange",
                        this.handleIceGatheringStateChangeEvent,
                    );
                    break;
            }
        });
        return ua;
    }

    private shouldAutoAnswer(request?: RTCSessionEvent["request"]): boolean {
        const remoteExtension = this.remoteExtension;
        const extensions = (
            this.config.popup_config as { extensions?: Record<string, { auto_answer?: boolean | null }> } | null
        )?.extensions;
        let extensionAutoAnswer: boolean | undefined;
        if (remoteExtension && extensions && Object.prototype.hasOwnProperty.call(extensions, remoteExtension)) {
            const configured = extensions[remoteExtension]?.auto_answer;
            if (typeof configured === "boolean") {
                extensionAutoAnswer = configured;
            }
        }

        if (extensionAutoAnswer === true) {
            return true;
        }
        if (this.hasAutoAnswerHeader(request)) {
            return true;
        }
        if (extensionAutoAnswer === false) {
            return false;
        }
        if (typeof this.user?.auto_answer === "boolean") {
            return this.user.auto_answer;
        }
        return Boolean(this.config.auto_answer);
    }

    private hasAutoAnswerHeader(request?: RTCSessionEvent["request"]): boolean {
        if (!this.config.auto_answer_headers || !request) {
            return false;
        }

        const callInfoMatch = request
            .getHeaders("Call-Info")
            .some((value) => /(?:^|[;,\s])answer-after\s*=\s*0(?=[;,\s]|$)/i.test(value));
        if (callInfoMatch) {
            return true;
        }

        const alertInfoMatch = request
            .getHeaders("Alert-Info")
            .some((value) => /auto[-_\s]?answer|intercom|(?:^|[;,\s])answer-after\s*=\s*0(?=[;,\s]|$)/i.test(value));
        if (alertInfoMatch) {
            return true;
        }

        const answerModeMatch = request
            .getHeaders("Answer-Mode")
            .some((value) => /^\s*auto(?:\s*;|\s*$)/i.test(value));
        return answerModeMatch;
    }

    private handleIceGatheringStateChangeEvent(e: any) {
        console.debug("ICE gathering state changed:", e.target?.iceGatheringState);
        if (e.target?.iceGatheringState === "complete") {
            console.debug("ICE gathering complete");
            if (this.iceCandidateTimeout != null) {
                clearTimeout(this.iceCandidateTimeout);
            }
        }
    }

    private async handleRemoteTrackEvent(e: RTCTrackEvent) {
        let stream: MediaStream;
        if (e.streams.length > 0) {
            console.debug(`Received remote streams amount: ${e.streams.length}. Using first stream...`);
            stream = e.streams[0];
        } else {
            console.debug("No associated streams. Creating new stream...");
            stream = new MediaStream();
            stream.addTrack(e.track);
        }

        let remoteAudio = document.getElementById("remoteAudio") as HTMLAudioElement;
        if (e.track.kind === "audio" && remoteAudio.srcObject != stream) {
            this.remoteAudioStream = stream;
            remoteAudio.srcObject = stream;
            try {
                await remoteAudio.play();
            } catch (err) {
                console.error("Error starting audio playback: " + err);
            }
        }

        if (e.track.kind === "video" && this.config.sip_video) {
            console.debug("Received remote video track");
            this.remoteVideoStream = stream;
        }

        this.triggerUpdate();
    }

    // borrowed from https://github.com/lovelylain/ha-addon-iframe-card/blob/main/src/hassio-ingress.ts
    private setIngressCookie(session: string): string {
        document.cookie = `ingress_session=${session};path=/api/hassio_ingress/;SameSite=Strict${
            location.protocol === "https:" ? ";Secure" : ""
        }`;
        this.ingressSession = session;
        return session;
    }

    /**
     * Creates a new Supervisor ingress session and stores it in the ingress cookie.
     * Returns null when no Supervisor is available.
     */
    async createHassioSession(): Promise<string | null> {
        try {
            const resp: { session: string } = await this.callIngressWS(
                this.asteriskSlug !== null
                    ? { type: "supervisor/ingress/session", slug: this.asteriskSlug }
                    : null,
                { type: "supervisor/api", endpoint: "/ingress/session", method: "post" },
            );
            return this.setIngressCookie(resp.session);
        } catch (error) {
            if ((error as any)?.code === "unknown_command") {
                console.info("Home Assistant Supervisor API not available. Assuming not running on Home Assistant OS.");
                return null;
            }
            console.error("Error creating Hass.io session:", error);
            throw error;
        }
    }

    /**
     * Extends the current Supervisor ingress session, creating a new one when it expired.
     * Returns null when no Supervisor is available.
     */
    async ensureHassioSession(): Promise<string | null> {
        if (this.ingressSession !== null) {
            try {
                await this.validateHassioSession(this.ingressSession);
                return this.ingressSession;
            } catch (error) {
                console.warn("SIP Core: ingress session is no longer valid, creating a new one", error);
            }
        }
        return this.createHassioSession();
    }

    private async validateHassioSession(session: string) {
        await this.callIngressWS(
            { type: "supervisor/ingress/validate_session", session },
            { type: "supervisor/api", endpoint: "/ingress/validate_session", method: "post", data: { session } },
        );
        this.setIngressCookie(session);
    }

    /**
     * Home Assistant 2026.12 made the generic `supervisor/api` command admin-only and added
     * dedicated `supervisor/ingress/*` commands that non-admin users may call for add-ons whose
     * ingress panel is visible to them. Use those first and only fall back to `supervisor/api`
     * on older Home Assistant versions that do not know the new commands.
     */
    private async callIngressWS<T = any>(message: Record<string, any> | null, legacyMessage: Record<string, any>): Promise<T> {
        if (message !== null) {
            try {
                return await this.hass.callWS(message);
            } catch (error) {
                if ((error as any)?.code !== "unknown_command") throw error;
            }
        }
        return this.hass.callWS(legacyMessage);
    }

    // The Supervisor drops a session after 15 minutes without validation
    private startIngressKeepAlive() {
        if (this.ingressKeepAliveHandle != null) {
            clearInterval(this.ingressKeepAliveHandle);
        }
        this.ingressKeepAliveHandle = setInterval(() => {
            this.ensureHassioSession().catch((error) => {
                console.error("SIP Core: failed to keep ingress session alive:", error);
            });
        }, 60000);
    }

    /** Returns a list of audio devices of the specified kind */
    async getAudioDevices(audioKind: AUDIO_DEVICE_KIND) {
        console.debug(`Fetching audio devices of kind: ${audioKind}`);
        // first get permission to use audio devices
        let stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());

        const devices = await navigator.mediaDevices.enumerateDevices();
        return devices.filter((device) => device.kind == audioKind);
    }
}

/** @hidden */
const sipCore = new SIPCore();
await sipCore.init().catch((error) => {
    console.error("Error initializing SIP Core:", error);
});
(window as any).sipCore = sipCore;
export { sipCore };

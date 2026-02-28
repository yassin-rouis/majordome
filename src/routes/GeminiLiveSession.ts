import { GoogleGenAI, LiveServerMessage, Modality, Session } from '@google/genai';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface GeminiLiveConfig {
    apiKey: string;
    model?: string;
    tools?: { functionDeclarations: { name: string; description?: string; parameters?: object }[] }[];
    sampleRateOut?: number; // sample rate de l'audio Gemini (défaut: 24000)
    sampleRateIn?: number;  // sample rate du micro (défaut: 16000)
    /** Message texte envoyé à Gemini juste après l'ouverture de la session (préshot / system prompt) */
    preshootMessage?: string;
}

export interface ToolCallEvent {
    id: string | undefined;
    name: string | undefined;
    args: object | undefined;
    /** Appelez cette fonction pour renvoyer le résultat à Gemini */
    respond: (result: unknown) => void;
}

export interface AudioChunkEvent {
    durationSeconds: number;
    samples: number;
}

export interface TranscriptionEvent {
    text: string;
}

export interface SessionErrorEvent {
    message: string;
    raw: unknown;
}

// ── Map des événements émis ───────────────────────────────────────────────────

export interface GeminiLiveEvents {
    /** Session WebSocket ouverte et micro actif */
    'session:start': void;
    /** Session fermée proprement */
    'session:stop': void;
    /** Erreur WebSocket ou fatale */
    'session:error': SessionErrorEvent;
    /** Gemini a terminé un tour de parole */
    'turn:complete': { chunksPlayed: number };
    /** Gemini commence à parler (premier chunk audio du tour) */
    'turn:start': void;
    /** Un chunk audio PCM a été reçu et mis en file de lecture */
    'audio:chunk': AudioChunkEvent;
    /** Transcription de la réponse Gemini */
    'transcription': TranscriptionEvent;
    /** Gemini demande l'exécution d'un outil */
    'tool:call': ToolCallEvent;
}

type Listener<T> = T extends void ? () => void : (event: T) => void;

// ── Mini EventEmitter typé (pas de dépendance Node.js) ───────────────────────

class TypedEventEmitter<Events extends Record<string, unknown>> {
    private _listeners: { [K in keyof Events]?: Set<Listener<Events[K]>> } = {};

    on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): this {
        if (!this._listeners[event]) this._listeners[event] = new Set();
        this._listeners[event]!.add(listener);
        return this;
    }

    off<K extends keyof Events>(event: K, listener: Listener<Events[K]>): this {
        this._listeners[event]?.delete(listener);
        return this;
    }

    offAll(): this {
        for(const lKey in this._listeners) {
            const listener = this._listeners[lKey]!;
            listener.forEach(fn => listener.delete(fn))
        }
        return this;
    }

    once<K extends keyof Events>(event: K, listener: Listener<Events[K]>): this {
        const wrapper = ((e: Events[K]) => {
            (listener as (e: Events[K]) => void)(e);
            this.off(event, wrapper as Listener<Events[K]>);
        }) as Listener<Events[K]>;
        return this.on(event, wrapper);
    }

    protected emit<K extends keyof Events>(event: K, ...args: Events[K] extends void ? [] : [Events[K]]): void {
        this._listeners[event]?.forEach(l => (l as (...a: unknown[]) => void)(...args));
    }
}

// ── GeminiLiveSession ─────────────────────────────────────────────────────────

// @ts-expect-error Erreur de type au niveau de GeminiLiveEvents
export class GeminiLiveSession extends TypedEventEmitter<GeminiLiveEvents> {

    // ── Config ────────────────────────────────────────────────────────────────
    private readonly _ai: GoogleGenAI;
    private readonly _model: string;
    private readonly _tools: GeminiLiveConfig['tools'];
    private readonly _sampleRateOut: number;
    private readonly _sampleRateIn: number;
    private readonly _preshootMessage: string | undefined;

    // ── État runtime ──────────────────────────────────────────────────────────
    private _session: Session | null = null;
    private _audioCtx: AudioContext | null = null;
    private _micCtx: AudioContext | null = null;
    private _micStream: MediaStream | null = null;
    private _workletNode: AudioWorkletNode | null = null;
    private _nextPlayTime = 0;
    private _running = false;
    private _messageQueue: LiveServerMessage[] = [];
    private _messageResolver: ((msg: LiveServerMessage) => void) | null = null;
    private _audioChunkCount = 0;
    private _pendingToolResponses: Map<string | undefined, (result: unknown) => void> = new Map();

    constructor(config: GeminiLiveConfig) {
        super();
        this._ai = new GoogleGenAI({ apiKey: config.apiKey });
        this._model = config.model ?? 'gemini-2.5-flash-native-audio-preview-12-2025';
        this._tools = config.tools;
        this._sampleRateOut = config.sampleRateOut ?? 24000;
        this._sampleRateIn = config.sampleRateIn ?? 16000;
        this._preshootMessage = config.preshootMessage;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // API publique
    // ─────────────────────────────────────────────────────────────────────────

    get isRunning(): boolean {
        return this._running;
    }

    /** Démarre la session : micro + WebSocket + boucle de réception infinie */
    async start(): Promise<void> {
        if (this._running) {
            console.warn('[GeminiLiveSession] Déjà en cours — ignoré');
            return;
        }
        this._running = true;

        try {
            await this._setupAudio();
            await this._setupMicrophone();
            await this._connectSession();
            this.emit('session:start');
            // Lance la boucle de réception sans bloquer start()
            this._runLoop().catch(e => {
                this.emit('session:error', { message: String(e), raw: e });
                this.stop();
            });
        } catch (e) {
            this._running = false;
            this.emit('session:error', { message: String(e), raw: e });
            throw e;
        }
    }

    /** Arrête proprement la session */
    async stop(): Promise<void> {
        if (!this._running) return;
        this._running = false;
        console.log('[GeminiLiveSession] 🛑 Arrêt...');

        this._workletNode?.disconnect();
        this._workletNode?.port.close();
        this._micStream?.getTracks().forEach(t => t.stop());

        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        try { await this._micCtx?.close(); } catch (_) { /* ignore */ }
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        try { await this._audioCtx?.close(); } catch (_) { /* ignore */ }

        this._session?.close();

        this._session = null;
        this._audioCtx = null;
        this._micCtx = null;
        this._micStream = null;
        this._workletNode = null;
        this._nextPlayTime = 0;
        this._audioChunkCount = 0;
        this._messageQueue = [];
        this._messageResolver = null;
        this._pendingToolResponses.clear();

        this.emit('session:stop');
        console.log('[GeminiLiveSession] ✅ Arrêté');
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Internals — setup
    // ─────────────────────────────────────────────────────────────────────────

    private async _setupAudio(): Promise<void> {
        this._audioCtx = new AudioContext({ sampleRate: this._sampleRateOut });
        console.log('[GeminiLiveSession] 🔊 AudioContext créé');
    }

    private async _setupMicrophone(): Promise<void> {
        console.log('[GeminiLiveSession] 🎙️ Accès microphone...');
        this._micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this._micCtx = new AudioContext({ sampleRate: this._sampleRateIn });

        console.log('[GeminiLiveSession] 🔧 Chargement AudioWorklet...');
        await this._micCtx.audioWorklet.addModule('/mic-processor.js');

        const micSource = this._micCtx.createMediaStreamSource(this._micStream);
        this._workletNode = new AudioWorkletNode(this._micCtx, 'mic-processor');
        micSource.connect(this._workletNode);
        // workletNode non connecté à destination → pas d'écho

        console.log('[GeminiLiveSession] ✅ Microphone prêt');
    }

    private async _connectSession(): Promise<void> {
        console.log('[GeminiLiveSession] 🔌 Connexion Gemini Live...');
        this._session = await this._ai.live.connect({
            model: this._model,
            callbacks: {
                onopen: () => console.log('[GeminiLiveSession] ✅ WebSocket ouvert'),
                onmessage: (msg: LiveServerMessage) => this._enqueueMessage(msg),
                onerror: (e: ErrorEvent) => {
                    this.emit('session:error', { message: e.message, raw: e });
                },
                onclose: (e: CloseEvent) => {
                    console.warn('[GeminiLiveSession] 🔴 WebSocket fermé:', e.reason || '(sans raison)');
                    if (this._running) this.stop();
                },
            },
            config: {
                responseModalities: [Modality.AUDIO],
                ...(this._tools ? { tools: this._tools } : {}),
            },
        });

        // Branchement micro → Gemini
        this._workletNode!.port.onmessage = (e: MessageEvent<Float32Array>) => {
            if (!this._session || !this._running) return;
            const b64 = GeminiLiveSession._float32ToPcm16Base64(e.data);
            this._audioChunkCount++;
            if (this._audioChunkCount % 20 === 1) {
                console.log(`[GeminiLiveSession] 📤 Mic chunk #${this._audioChunkCount}`);
            }
            this._session.sendRealtimeInput({
                audio: { data: b64, mimeType: `audio/pcm;rate=${this._sampleRateIn}` },
            });
        };

        console.log('[GeminiLiveSession] 🟢 Session établie');

        // Envoi du message de préshot si défini
        if (this._preshootMessage) {
            console.log('[GeminiLiveSession] 📨 Envoi du message de préshot...');
            this._session.sendClientContent({
                turns: [{ role: 'user', parts: [{ text: this._preshootMessage }] }],
                turnComplete: true,
            });
            console.log('[GeminiLiveSession] ✅ Message de préshot envoyé');
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Internals — boucle infinie de réception
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Boucle principale : écoute les messages Gemini indéfiniment,
     * reset les compteurs à chaque nouveau tour, et continue après turnComplete.
     */
    private async _runLoop(): Promise<void> {
        console.log('[GeminiLiveSession] 🔄 Boucle de réception démarrée');
        let chunksThisTurn = 0;
        let turnStarted = false;

        while (this._running) {
            const message = await this._waitMessage();
            if (!message) break; // session stoppée

            // ── Tool call ─────────────────────────────────────────────────────
            if (message.toolCall) {
                for (const fc of message.toolCall.functionCalls ?? []) {
                    console.log(`[GeminiLiveSession] 🔧 Tool call: ${fc.name}`);

                    const respond = (result: unknown) => {
                        this._session?.sendToolResponse({
                            functionResponses: [{ id: fc.id, name: fc.name, response: { result } }],
                        });
                        console.log(`[GeminiLiveSession] ✅ Réponse outil "${fc.name}" envoyée`);
                    };

                    this.emit('tool:call', {
                        id: fc.id,
                        name: fc.name,
                        args: fc.args as object | undefined,
                        respond,
                    });
                }
            }

            // ── Audio ─────────────────────────────────────────────────────────
            if (message.data) {
                if (!turnStarted) { this.emit('turn:start'); turnStarted = true; }
                const info = this._playPcm16Base64(message.data as string);
                this.emit('audio:chunk', info);
                chunksThisTurn++;

            } else if (message.serverContent?.modelTurn?.parts) {
                const transcription = message.serverContent.outputTranscription?.text;
                if (transcription) {
                    this.emit('transcription', { text: transcription });
                    console.log(`[GeminiLiveSession] 📝 Transcription: ${transcription}`);
                }
                for (const part of message.serverContent.modelTurn.parts) {
                    if (part.inlineData?.data) {
                        if (!turnStarted) { this.emit('turn:start'); turnStarted = true; }
                        const info = this._playPcm16Base64(part.inlineData.data);
                        this.emit('audio:chunk', info);
                        chunksThisTurn++;
                    }
                }
            }

            // ── Fin de tour → on reset et on CONTINUE d'écouter ──────────────
            if (message.serverContent?.turnComplete) {
                console.log(`[GeminiLiveSession] ✅ Tour terminé (${chunksThisTurn} chunks)`);
                this.emit('turn:complete', { chunksPlayed: chunksThisTurn });
                chunksThisTurn = 0;
                turnStarted = false;
                // ↑ Pas de break → la boucle repart et attend le prochain tour
            }
        }

        console.log('[GeminiLiveSession] 🏁 Boucle terminée');
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Internals — queue de messages (push/pull sans polling)
    // ─────────────────────────────────────────────────────────────────────────

    private _enqueueMessage(msg: LiveServerMessage): void {
        if (this._messageResolver) {
            const resolve = this._messageResolver;
            this._messageResolver = null;
            resolve(msg);
        } else {
            this._messageQueue.push(msg);
        }
    }

    private _waitMessage(): Promise<LiveServerMessage | null> {
        if (!this._running) return Promise.resolve(null);
        if (this._messageQueue.length > 0) {
            return Promise.resolve(this._messageQueue.shift()!);
        }
        return new Promise(resolve => {
            this._messageResolver = resolve;
        });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Internals — audio
    // ─────────────────────────────────────────────────────────────────────────

    private _playPcm16Base64(b64: string): AudioChunkEvent {
        const ctx = this._audioCtx!;
        if (ctx.state === 'suspended') ctx.resume();

        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

        const samples = new Int16Array(bytes.buffer);
        const float32 = new Float32Array(samples.length);
        for (let i = 0; i < samples.length; i++) float32[i] = samples[i] / 32768;

        const buf = ctx.createBuffer(1, float32.length, this._sampleRateOut);
        buf.getChannelData(0).set(float32);

        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);

        const now = ctx.currentTime;
        const start = this._nextPlayTime > now + 0.01 ? this._nextPlayTime : now + 0.01;
        src.start(start);
        this._nextPlayTime = start + buf.duration;

        console.log(`[GeminiLiveSession] 🔊 durée: ${buf.duration.toFixed(3)}s — start: ${start.toFixed(3)}s`);
        return { durationSeconds: buf.duration, samples: float32.length };
    }

    private static _float32ToPcm16Base64(float32: Float32Array): string {
        const int16 = new Int16Array(float32.length);
        for (let i = 0; i < float32.length; i++) {
            const s = Math.max(-1, Math.min(1, float32[i]));
            int16[i] = s < 0 ? s * 32768 : s * 32767;
        }
        const bytes = new Uint8Array(int16.buffer);
        let bin = '';
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        return btoa(bin);
    }
}
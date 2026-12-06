import { deepRedactSensitive } from './redact-sensitive';
import { kafka, kafkaEnabled } from "../kafka";

type LogLevel = "info" | "error" | "warning" | "success" | "debug";

interface LogPayload {
    type: LogLevel;
    message: string;
    timestamp: string;
    source: string;
    requestId?: string;
    userId?: string;
    metadata?: Record<string, any>;
}

class LoggerService {
    private producer = kafka.producer({
        maxInFlightRequests: 1,
        idempotent: true,
        transactionTimeout: 30000,
    });
    private isConnected = false;
    private connectionPromise: Promise<void> | null = null;
    // After a failed connect, skip Kafka for a while so requests never wait on it.
    private retryAfter = 0;
    private readonly cooldownMs = 30000;

    private async ensureConnection(): Promise<void> {
        if (this.isConnected) return;
        
        if (this.connectionPromise) {
            return this.connectionPromise;
        }

        this.connectionPromise = this.connect();
        return this.connectionPromise;
    }

    private async connect(): Promise<void> {
        try {
            await this.producer.connect();
            this.isConnected = true;
            this.connectionPromise = null;
            console.log('[Logger] Kafka producer connected successfully');
        } catch (error) {
            this.connectionPromise = null;
            this.retryAfter = Date.now() + this.cooldownMs;
            throw error;
        }
    }

    async sendLog(params: {
        type?: LogLevel;
        message: string;
        source?: string;
        requestId?: string;
        userId?: string;
        metadata?: Record<string, any>;
    }): Promise<void> {
        const {
            type = "info",
            message,
            source = "unknown-service",
            requestId,
            userId,
            metadata
        } = params;

        const sanitizedMessage = this.sanitizeMessage(message);
        const sanitizedMetadata = this.sanitizeMetadata(metadata);

        const logPayload: LogPayload = {
            type,
            message: sanitizedMessage,
            timestamp: new Date().toISOString(),
            source,
            ...(requestId && { requestId }),
            ...(userId && { userId }),
            ...(sanitizedMetadata && { metadata: sanitizedMetadata })
        };

        const toConsole = () =>
            // The metadata goes too (already sanitized): for an admin audit
            // entry it is the only place the admin and the target are named,
            // and a console line without them records that something happened
            // but not who did it.
            console.log(
                `[${logPayload.timestamp}] ${source} [${type.toUpperCase()}] ${sanitizedMessage}` +
                (userId ? ` user=${userId}` : '') +
                (sanitizedMetadata ? ` ${JSON.stringify(sanitizedMetadata)}` : ''),
            );

        if (!kafkaEnabled || Date.now() < this.retryAfter) {
            toConsole();
            return;
        }

        try {
            await this.ensureConnection();

            await this.producer.send({
                topic: "logs",
                messages: [{
                    key: source,
                    value: JSON.stringify(logPayload),
                    timestamp: Date.now().toString()
                }],
            });
        } catch {
            this.isConnected = false;
            this.retryAfter = Date.now() + this.cooldownMs;
            console.warn('[Logger] Kafka is not reachable, logging to the console for now');
            toConsole();
        }
    }

    private sanitizeMessage(message: string): string {
        const sensitivePatterns = [
            /password[\s]*[:=][\s]*["']?[^\s"']+["']?/gi,
            /token[\s]*[:=][\s]*["']?[^\s"']+["']?/gi,
            /key[\s]*[:=][\s]*["']?[^\s"']+["']?/gi,
            /secret[\s]*[:=][\s]*["']?[^\s"']+["']?/gi,
            /authorization[\s]*[:=][\s]*["']?[^\s"']+["']?/gi,
        ];

        let sanitized = message;
        sensitivePatterns.forEach(pattern => {
            sanitized = sanitized.replace(pattern, (match) => {
                const parts = match.split(/[:=]/);
                return `${parts[0]}:***REDACTED***`;
            });
        });

        return sanitized;
    }

    private sanitizeMetadata(metadata?: Record<string, any>): Record<string, any> | undefined {
        if (!metadata) return undefined;

        // The deep redactor handles upload payloads, tokens and oversized
        // strings at any depth; the extra keys here are the ones this logger
        // always hid. Both now walk nested objects and arrays: a secret one
        // level down used to pass straight through.
        const extraKeys = ['secret', 'key', 'authorization', 'cookie'];
        const walk = (value: any): any => {
            if (Array.isArray(value)) return value.map(walk);
            if (value && typeof value === 'object') {
                const out: Record<string, any> = {};
                for (const [k, v] of Object.entries(value)) {
                    out[k] = extraKeys.some((e) => k.toLowerCase().includes(e))
                        ? '***REDACTED***'
                        : walk(v);
                }
                return out;
            }
            return value;
        };

        // The redactor copies objects by their own keys, so a Date or an Error
        // would come out as {}. Turn them into text first, and cut a circular
        // reference instead of recursing forever.
        const seen = new WeakSet<object>();
        const plain = (value: any): any => {
            if (value instanceof Date) return value.toISOString();
            if (value instanceof Error) return { name: value.name, message: value.message };
            if (Array.isArray(value)) {
                if (seen.has(value)) return '[Circular]';
                seen.add(value);
                const out = value.map(plain);
                seen.delete(value);
                return out;
            }
            if (value && typeof value === 'object') {
                if (seen.has(value)) return '[Circular]';
                seen.add(value);
                const out: Record<string, any> = {};
                for (const [k, v] of Object.entries(value)) out[k] = plain(v);
                seen.delete(value);
                return out;
            }
            return value;
        };

        // Odd metadata must never throw out of the logger: the entry is
        // written without it instead.
        try {
            return walk(deepRedactSensitive(plain(metadata)));
        } catch {
            return { metadataDropped: 'could not be sanitized' };
        }
    }

    async disconnect(): Promise<void> {
        if (this.isConnected) {
            await this.producer.disconnect();
            this.isConnected = false;
            console.log('[Logger] Kafka producer disconnected');
        }
    }
}


const loggerService = new LoggerService();


export async function sendLog(params: {
    type?: "info" | "error" | "warning" | "success" | "debug";
    message: string;
    source?: string;
    requestId?: string;
    userId?: string;
    metadata?: Record<string, any>;
}): Promise<void> {
    return loggerService.sendLog(params);
}


export { loggerService };

// This module used to install its own SIGTERM/SIGINT handler that disconnected
// the producer and called process.exit(0). It is imported by every service's
// logging middleware, so that handler ran before the service could close its
// server or wait for a job: in-flight requests were reset, a running cron was
// cut mid-write, and exit 0 reported it as a clean shutdown.
//
// The shutdown sequence lives in @packages/libs/lifecycle now, and it owns the
// exit. It calls loggerService.disconnect() to flush, bounded, so the last log
// lines still reach Kafka.
export const flushLogs = (): Promise<void> => loggerService.disconnect();
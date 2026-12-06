import { kafka, kafkaEnabled } from "@packages/libs/kafka";
import { clients } from "./main";
import { WebSocket } from "ws";

interface LogMessage {
    type: "info" | "error" | "warning" | "success" | "debug";
    message: string;
    timestamp: string;
    source: string;
    requestId?: string;
    userId?: string;
    metadata?: Record<string, any>;
}

// The slice of kafkajs this service uses. Narrow on purpose: the retry and the
// batch loop are what row 401 and row 404 are about, and a test can drive both
// through this without a broker.
type LogConsumerClient = {
    connect: () => Promise<void>;
    subscribe: (args: { topic: string; fromBeginning?: boolean }) => Promise<void>;
    run: (args: { eachBatch: EachBatchHandler }) => Promise<void>;
    disconnect: () => Promise<void>;
};

type EachBatchPayload = {
    batch: { messages: Array<{ value: Buffer | null; offset: string }> };
    resolveOffset: (offset: string) => void;
    heartbeat: () => Promise<void>;
};
type EachBatchHandler = (payload: EachBatchPayload) => Promise<void>;

type LogConsumerDeps = {
    consumer?: LogConsumerClient;
    enabled?: boolean;
    // Injected so the retry ladder can be exercised without waiting it out.
    sleep?: (ms: number) => Promise<void>;
};

export class LogConsumerService {
    private consumer: LogConsumerClient;
    private enabled: boolean;
    private sleep: (ms: number) => Promise<void>;

    private logQueue: LogMessage[] = [];
    private readonly maxQueueSize = 1000; 
    private readonly batchInterval = 3000;
    private readonly maxBatchSize = 50;
    private isProcessing = false;
    private processingInterval: NodeJS.Timeout | null = null;
    private isConnected = false;
    private started = false;
    private connectAttempts = 0;
    private lastConnectError: string | null = null;
    // Bounded backoff, unbounded patience: the wait stops growing at a minute,
    // the attempts never stop (row 401).
    private retryDelay = 2000;
    private readonly maxRetryDelay = 60000;

    constructor(deps: LogConsumerDeps = {}) {
        this.enabled = deps.enabled ?? kafkaEnabled;
        this.sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
        this.consumer = deps.consumer ?? kafka.consumer({
            groupId: "log-events-group",
            sessionTimeout: 30000,
            heartbeatInterval: 3000,
            maxWaitTimeInMs: 5000,
            allowAutoTopicCreation: false
        });
    }

    async start(): Promise<void> {
        if (!this.enabled) {
            console.log('[LogConsumer] Kafka is off, not consuming logs');
            return;
        }
        // main.ts is the one caller. The second call used to race the first: its
        // connect was rejected as already connected, walked the whole retry
        // ladder and then reported Kafka as unreachable on a healthy boot, which
        // is the kind of false alarm people learn to ignore (row 401). It could
        // also have installed the batch interval twice.
        if (this.started) {
            console.warn('[LogConsumer] start() was called more than once, ignoring this call');
            return;
        }
        this.started = true;

        await this.connectUntilConnected();
        this.startBatchProcessing();
    }

    /**
     * Connects, and keeps trying for as long as the process lives. The wait
     * grows to a minute and stays there; the attempts never stop, because the
     * alternative is a live log stream that ends at the first broker blip and
     * says so once (row 401).
     */
    private async connectUntilConnected(): Promise<void> {
        for (;;) {
            this.connectAttempts += 1;
            try {
                await this.connectAndRun();
                this.isConnected = true;
                this.lastConnectError = null;
                console.log(`[LogConsumer] Connected and consuming logs (attempt ${this.connectAttempts})`);
                return;
            } catch (error) {
                this.isConnected = false;
                this.lastConnectError = error instanceof Error ? error.message : String(error);
                console.error(
                    `[LogConsumer] Kafka connect failed (attempt ${this.connectAttempts}), retrying in ${this.retryDelay}ms:`,
                    error
                );
                await this.sleep(this.retryDelay);
                this.retryDelay = Math.min(Math.round(this.retryDelay * 1.5), this.maxRetryDelay);
            }
        }
    }

    private async connectAndRun(): Promise<void> {
        await this.consumer.connect();
        await this.consumer.subscribe({
            topic: "logs",
            fromBeginning: false
        });
        await this.consumer.run({ eachBatch: (payload) => this.handleBatch(payload) });
    }

    private async handleBatch({ batch, resolveOffset, heartbeat }: EachBatchPayload): Promise<void> {
        for (const message of batch.messages) {
            try {
                if (message.value) {
                    const logData = JSON.parse(message.value.toString()) as LogMessage;
                    if (this.isValidLogMessage(logData)) {
                        this.addToQueue(logData);
                    } else {
                        console.warn('[LogConsumer] Skipping a message that is not a log line at offset', message.offset);
                    }
                } else {
                    console.warn('[LogConsumer] Skipping a message with no value at offset', message.offset);
                }
            } catch (error) {
                console.error('[LogConsumer] Skipping a message that is not JSON at offset', message.offset, error);
            } finally {
                // The question is not "did we handle it" but "did the offset
                // move past it". A message that will never parse, or a
                // tombstone, has to move the committed position or everything
                // behind it waits forever and the same message comes back after
                // every restart (row 404). Resolving in a finally is deliberate.
                resolveOffset(message.offset);
            }
            await heartbeat();
        }
    }

    private isValidLogMessage(data: any): data is LogMessage {
        return (
            data &&
            typeof data.type === 'string' &&
            typeof data.message === 'string' &&
            typeof data.timestamp === 'string' &&
            typeof data.source === 'string' &&
            ['info', 'error', 'warning', 'success', 'debug'].includes(data.type)
        );
    }

    private addToQueue(logData: LogMessage): void {
        
        if (this.logQueue.length >= this.maxQueueSize) {
           
            const removeCount = Math.floor(this.maxQueueSize * 0.1); 
            this.logQueue.splice(0, removeCount);
            console.warn(`[LogConsumer] Queue size limit reached, removed ${removeCount} oldest logs`);
        }
        
        this.logQueue.push(logData);
    }

    private startBatchProcessing(): void {
        this.processingInterval = setInterval(() => {
            this.processLogBatch();
        }, this.batchInterval);
    }

    private async processLogBatch(): Promise<void> {
        if (this.isProcessing || this.logQueue.length === 0 || clients.size === 0) {
            return;
        }

        this.isProcessing = true;
        
        try {
            
            const batchSize = Math.min(this.maxBatchSize, this.logQueue.length);
            const logsToProcess = this.logQueue.splice(0, batchSize);
            
            if (logsToProcess.length === 0) {
                this.isProcessing = false;
                return;
            }

            console.log(`[LogConsumer] Processing ${logsToProcess.length} logs for ${clients.size} clients`);
            
            
            const groupedLogs = this.groupLogsByType(logsToProcess);
            
            
            const clientPromises = Array.from(clients).map(client => 
                this.sendLogsToClient(client, groupedLogs)
            );
            
            await Promise.allSettled(clientPromises);
            
        } catch (error) {
            console.error('[LogConsumer] Error in batch processing:', error);
        } finally {
            this.isProcessing = false;
        }
    }

    private groupLogsByType(logs: LogMessage[]): Record<string, LogMessage[]> {
        return logs.reduce((groups, log) => {
            if (!groups[log.type]) {
                groups[log.type] = [];
            }
            groups[log.type].push(log);
            return groups;
        }, {} as Record<string, LogMessage[]>);
    }

    private async sendLogsToClient(client: WebSocket, groupedLogs: Record<string, LogMessage[]>): Promise<void> {
        try {
            if (client.readyState !== WebSocket.OPEN) {
                return;
            }

            
            for (const [type, logs] of Object.entries(groupedLogs)) {
                if (logs.length === 0) continue;
                
                const payload = {
                    type: 'log_batch',
                    logType: type,
                    logs: logs,
                    timestamp: new Date().toISOString(),
                    count: logs.length
                };
                
                client.send(JSON.stringify(payload));
            }
        } catch {
            if (client.readyState !== WebSocket.OPEN) {
                clients.delete(client);
            }
        }
    }

    async stop(): Promise<void> {
        console.log('[LogConsumer] Shutting down...');
        
        if (this.processingInterval) {
            clearInterval(this.processingInterval);
            this.processingInterval = null;
        }
        
        
        if (this.logQueue.length > 0) {
            console.log(`[LogConsumer] Processing ${this.logQueue.length} remaining logs before shutdown`);
            await this.processLogBatch();
        }
        
        if (this.isConnected) {
            await this.consumer.disconnect();
            this.isConnected = false;
        }
        
        console.log('[LogConsumer] Shutdown complete');
    }

    /** What the status route reports, so a dead stream is visible rather than inferred (row 401). */
    getStatus(): {
        enabled: boolean;
        connected: boolean;
        connectAttempts: number;
        lastConnectError: string | null;
        queueSize: number;
        isProcessing: boolean;
        batchLoopRunning: boolean;
    } {
        return {
            enabled: this.enabled,
            connected: this.isConnected,
            connectAttempts: this.connectAttempts,
            lastConnectError: this.lastConnectError,
            queueSize: this.logQueue.length,
            isProcessing: this.isProcessing,
            batchLoopRunning: this.processingInterval !== null
        };
    }

    getQueueStatus(): { queueSize: number; isProcessing: boolean; isConnected: boolean } {
        return {
            queueSize: this.logQueue.length,
            isProcessing: this.isProcessing,
            isConnected: this.isConnected
        };
    }
}


const logConsumerService = new LogConsumerService();


export { logConsumerService };


export const consumeKafkaMessages = async (): Promise<void> => {
    return logConsumerService.start();
};


// The SIGTERM/SIGINT handlers that used to live here called process.exit(0) as
// soon as the consumer stopped, which cut the server off from its own shutdown.
// @packages/libs/lifecycle owns the sequence now and calls stop() as its
// onDrained step, so the queued log lines are still flushed.

// main.ts calls consumeKafkaMessages() once the server is listening. Calling it
// here as well started the consumer twice on every boot (row 401).
import {kafka, kafkaEnabled} from "@packages/libs/kafka";
import prisma from "@packages/libs/prisma";
import {Consumer,EachMessagePayload} from "kafkajs";
import { incrementUnseenCount } from "@packages/libs/redis/message.redis";

interface BufferedMessage {
    conversationId : string;
    senderId : string;
    senderType : string;
    content : string;
    createdAt: string;
}

const TOPIC = "chat.new_message";
const GROUP_ID = "chat-message-db-writer";
const BATCH_INTERVAL_MS = 3000;

let buffer:BufferedMessage[] = [];
let flushTimer:NodeJS.Timeout | null = null;

export async function startConsumer(){
    if(!kafkaEnabled){
        console.log("Kafka is off, chat consumer not started");
        return;
    }
    const consumer:Consumer = kafka.consumer({groupId:GROUP_ID});
    await consumer.connect();
    await consumer.subscribe({topic:TOPIC,fromBeginning : false});
    console.log(`Kafka consumer connected and subscribed to "${TOPIC}."`);
    
    await consumer.run({
        eachMessage: async({message} : EachMessagePayload)=>{
            if(!message.value) return;
            try {
                const parsed : BufferedMessage = JSON.parse(message.value.toString());
                const required = ["conversationId", "senderId", "senderType", "content"];
                if (!required.every((f) => typeof (parsed as any)[f] === "string" && (parsed as any)[f].trim() !== "")) {
                    console.error("chat-message.consumer: dropping malformed message", parsed);
                    return;
                }
                buffer.push(parsed);

                if(buffer.length === 1 && !flushTimer){
                    flushTimer = setTimeout(flushBufferToDb,BATCH_INTERVAL_MS);
                }
            } catch (error) {
                console.error("Failed to parse kafka message:", error);
            }
        }
    });
}

async function flushBufferToDb() {
    const toInsert = buffer.splice(0,buffer.length);
    if(flushTimer){
        clearTimeout(flushTimer);
        flushTimer = null;
    }
    if(toInsert.length === 0) return;

    const prismaPayload = toInsert.map((msg)=>({
        conversationId:msg.conversationId,
        senderId : msg.senderId,
        senderType : msg.senderType,
        content : msg.content,
        createdAt : new Date(msg.createdAt),
    }));

    try {
        await prisma.message.createMany({
            data:prismaPayload,
        });
    } catch (error) {
        // Nothing was written, so the batch can safely be tried again.
        console.error("Error inserting messages to DB:",error);
        buffer.unshift(...toInsert);
        if(!flushTimer){
            flushTimer = setTimeout(flushBufferToDb,BATCH_INTERVAL_MS);
        }
        return;
    }

    // The messages are saved now. Unseen counters are best effort: a failed
    // increment must not put the batch back, or the messages get inserted twice.
    for (const msg of prismaPayload){
        const receiverType = msg.senderType === "user" ? "seller" : "user";
        try {
            await incrementUnseenCount(receiverType,msg.conversationId);
        } catch (error) {
            console.error("Failed to update unseen count:",error);
        }
    }
    console.log(`Flushed ${prismaPayload.length} messages to DB.`)
}

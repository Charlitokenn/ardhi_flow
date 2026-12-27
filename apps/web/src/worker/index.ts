import type {Env} from "./types";
import {routes} from "./app";
import {
    handleTenantProvisionDeadLetterQueue,
    handleTenantProvisionQueue,
    type ProvisionTenantMessage,
} from "./queue/provision-tenant";
import {handleSmsSendDeadLetterQueue, handleSmsSendQueue, type SmsSendMessage} from "./queue/send-sms";
import {handleSmsSweepQueue, type SmsSweepMessage} from "./queue/sms-sweep";
import {runSmsDeliverySweep} from "./cron/sms-delivery-sweep";
import {runTenantLifecycleSweep} from "./cron/tenant-lifecycle-sweep";
import {TenantPresence} from "./durable-objects/tenant-presence";

// Re-exported so wrangler can find the Durable Object class named in
// wrangler.jsonc's durable_objects binding (class_name: "TenantPresence").
export {TenantPresence};

export type {AppType} from "./app";

type QueueMessage = ProvisionTenantMessage | SmsSendMessage | SmsSweepMessage;

export default {
    fetch: routes.fetch,
    // One queue handler for the whole Worker, so it dispatches on the queue's name.
    queue: async (batch: MessageBatch<QueueMessage>, env: Env) => {
        switch (batch.queue) {
            case "sms-send":
                return handleSmsSendQueue(batch as MessageBatch<SmsSendMessage>, env);
            case "sms-send-dlq":
                return handleSmsSendDeadLetterQueue(batch as MessageBatch<SmsSendMessage>, env);
            case "sms-sweep":
                return handleSmsSweepQueue(batch as MessageBatch<SmsSweepMessage>, env);
            // Its own case on purpose: falling through would start a setup.
            case "tenant-provisioning-dlq":
                return handleTenantProvisionDeadLetterQueue(batch as MessageBatch<ProvisionTenantMessage>, env);
            default:
                return handleTenantProvisionQueue(batch as MessageBatch<ProvisionTenantMessage>, env);
        }
    },
    // One 30 minute cron (wrangler.jsonc triggers), two sweeps that cannot break each other.
    scheduled: async (_controller: ScheduledController, env: Env, ctx: ExecutionContext) => {
        ctx.waitUntil(runSmsDeliverySweep(env));
        ctx.waitUntil(runTenantLifecycleSweep(env));
    },
} satisfies ExportedHandler<Env, QueueMessage>;

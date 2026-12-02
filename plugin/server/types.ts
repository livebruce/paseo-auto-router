import type { PluginHookContext } from "@getpaseo/plugin/server";

export type PaseoApi = PluginHookContext["paseo"];
export type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type DelegateTimelineEvent = Parameters<Parameters<AgentHandle["timeline"]["subscribe"]>[0]>[0];
export type DelegateEvent = DelegateTimelineEvent["event"];
export type DelegateItem = Extract<DelegateEvent, { type: "timeline" }>["item"];
export type DelegatePermission = Extract<DelegateEvent, { type: "permission_requested" }>["request"];
export type SendOptions = NonNullable<Parameters<AgentHandle["send"]>[1]>;
export type SendAttachment = NonNullable<SendOptions["attachments"]>[number];
export type TimelinePage = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;

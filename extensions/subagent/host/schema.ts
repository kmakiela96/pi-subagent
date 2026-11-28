import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type TUnsafe } from "typebox";

export const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(
		Type.String({ description: "Working directory for the child process; must stay inside this project" }),
	),
	model: Type.Optional(Type.String({ minLength: 1, description: "Model override for this task only" })),
});

// pi 1.5.0: StringEnum returns a pi-schema Schema, which typebox cannot infer; same runtime JSON, so cast the type only.
const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: "Which agent directories to use. Default \"both\": the project's .pi/agents is searched first, then the user's ~/.pi/agent/agents. \"project\" or \"user\" narrows to one. Project agents from an untrusted project need user confirmation.",
	default: "both",
}) as unknown as TUnsafe<"user" | "project" | "both">;

export const SubagentParams = Type.Object({
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Tasks to dispatch; one entry is a normal dispatch" })),
	agent: Type.Optional(Type.String({ description: "Convenience form: agent name for a single task" })),
	task: Type.Optional(Type.String({ description: "Convenience form: task text for a single task" })),
	cwd: Type.Optional(Type.String({ description: "Convenience form: working directory for a single task" })),
	model: Type.Optional(Type.String({ minLength: 1, description: "Convenience form: model override for a single task" })),
	agentScope: Type.Optional(AgentScopeSchema),
});

// @ts-check
import { Type } from "typebox";

export const configSchema = Type.Object(
	{ blockedPaths: Type.Array(Type.String()), label: Type.Optional(Type.String()) },
	{ additionalProperties: false },
);

export const capability = "write";

export function install() {}

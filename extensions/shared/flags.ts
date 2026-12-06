/** Single rule for every XIEGENT_*=off switch: only the word off (any case, surrounding spaces) turns a feature off. */
export function isOff(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
	return (env[name] ?? "").trim().toLowerCase() === "off";
}

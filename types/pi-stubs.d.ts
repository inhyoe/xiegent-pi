/**
 * 호스트 모듈 타입 스텁 (타입검사 전용, 런타임 코드 아님).
 *
 * 실제 구현은 pi 호스트가 실행 시점에 제공한다. 이 파일은 `npm run typecheck`가
 * peer 모듈(@earendil-works/*, typebox) 없이도 extensions의 순수 TypeScript를
 * 검사할 수 있게 최소 선언만 둔다.
 *
 * 호스트 경계만 any로 두는 이유: 호스트 이벤트/컨텍스트/테마 객체의 정확한
 * 구조는 호스트 버전에 따라 바뀌고, 스텁이 구조를 단정하면 거짓 오류가 난다.
 * 그래서 콜백 인자·반환·테마는 any로 받고, extensions 내부 로직은 strict
 * 검사를 그대로 받는다.
 */

declare module "@earendil-works/pi-coding-agent" {
	export interface ExtensionAPI {
		on(event: string, handler: (...args: any[]) => any): any;
		registerTool<P = any, D = any>(tool: Record<string, any>): any;
		registerCommand(name: string, command: { description?: string; handler: (...args: any[]) => any } & Record<string, any>): any;
		registerProvider(name: string, provider: any): any;
		registerMessageRenderer<T = any>(type: string, render: (...args: any[]) => any): any;
		registerMcpServer(name: string, config: Record<string, unknown>): any;
		getAllTools(): any;
		getCommands(): any;
		sendMessage<T = any>(message: any, options?: any): any;
		sendUserMessage(message: string, options?: { expandPromptTemplates?: boolean; deliverAs?: "steer" | "followUp" }): any;
	}

	export function estimateTokens(message: any): number;
	export function findCutPoint(entries: any[], startIndex: number, endIndex: number, keepRecentTokens: number): { firstKeptEntryIndex: number };
	export function getAgentDir(): string;
	export class ProjectTrustStore {
		constructor(agentDir: string);
		get(cwd: string): boolean | null;
	}
	export function getMarkdownTheme(): any;
	export const SettingsManager: { create(cwd: string, agentDir?: string, options?: { projectTrusted?: boolean }): { getSettings(): unknown; drainErrors(): unknown[] } };
}

declare module "@earendil-works/pi-tui" {
	export class Container {
		constructor(...args: any[]);
		addChild(child: any): void;
	}

	export class Text {
		constructor(...args: any[]);
	}

	export class Spacer {
		constructor(...args: any[]);
	}

	export class Markdown {
		constructor(...args: any[]);
	}

	export function truncateToWidth(text: string, width: number): string;
}

declare module "typebox" {
	export const Type: any;
}

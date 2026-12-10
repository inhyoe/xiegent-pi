export function progressWidget() {
	let factory;
	return {
		setWidget(key, content) {
			if (key === "xiegent-task") factory = content;
		},
		read() {
			return factory?.({ requestRender() {} }, { fg: (_c, t) => t }).render(500).join("\n");
		},
	};
}

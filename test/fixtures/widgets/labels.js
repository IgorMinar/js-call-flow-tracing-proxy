let labels;

/** Whoever asks first pays for the initialization, which depends on the network. */
export function label(name) {
	labels ??= createLabels();
	return labels.get(name);
}
function createLabels() {
	return new Map(['a', 'b', 'c'].map((name) => createLabel(name)));
}
function createLabel(name) {
	return [name, `Widget ${name}`];
}

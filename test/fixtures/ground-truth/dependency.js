export function imported() {
	hit('imported');
	return 1;
}
export default class {
	static field = (() => {
		hit('staticField');
	})();
}

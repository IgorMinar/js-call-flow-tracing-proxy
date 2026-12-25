importScripts('/truth.js');
function workerFunction() {
	hit('workerFunction');
	return 1;
}
workerFunction();
setTimeout(() => {
	hit('workerTimer');
	postMessage(self.__truth);
}, 1);

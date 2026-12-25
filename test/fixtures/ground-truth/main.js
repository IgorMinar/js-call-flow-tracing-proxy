import { imported } from './dependency.js';

function moduleFunction() {
	hit('moduleFunction');
	return imported();
}
moduleFunction();

const work = [];
work.push(
	(async () => {
		hit('asyncArrow');
		await asyncCaller();
		for await (const _ of asyncGenerator());
	})(),
);
work.push(
	new Promise((resolve) => {
		hit('timerExecutor');
		setTimeout(() => {
			hit('timerArrow');
			timerCallback();
			setTimeout(resolve, 30);
		}, 5);
	}),
);
work.push(
	new Promise((resolve) => {
		hit('frameExecutor');
		requestAnimationFrame(() => {
			hit('frameArrow');
			frameCallback();
			resolve();
		});
	}),
);
work.push(
	fetch('/api/item?id=1')
		.then((response) => {
			hit('fetchThen');
			return response.json();
		})
		.then((json) => {
			hit('jsonThen');
			return json;
		}),
);
work.push(
	import('./lazy.js').then((module) => {
		hit('importThen');
		return module.lazy();
	}),
);

new MutationObserver(mutationCallback).observe(document.body, { childList: true });
document.body.append('x');
button.addEventListener('click', clickListener);
button.click();

work.push(
	new Promise((resolve) => {
		hit('workerExecutor');
		const worker = new Worker('/worker.js');
		worker.onmessage = ({ data }) => {
			hit('workerMessage');
			document.documentElement.dataset.workerTruth = JSON.stringify(data);
			resolve();
		};
	}),
);
work.push(
	new Promise((resolve) => {
		hit('iframeExecutor');
		const iframe = document.createElement('iframe');
		iframe.src = '/frame.html';
		iframe.onload = () => {
			hit('iframeLoad');
			iframe.contentWindow.frameFunction();
			resolve();
		};
		document.body.append(iframe);
	}),
);

await Promise.all(work);
document.documentElement.dataset.truth = JSON.stringify(__truth);

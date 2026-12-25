import { label } from './labels.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url) {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: ${response.status}`);
	return response.json();
}

function render(element, items) {
	element.replaceChildren(...items.map((item) => createRow(item)));
}
function createRow(item) {
	const row = document.createElement('div');
	row.textContent = format(item);
	return row;
}
const format = (item) => `#${item}`;

/** Several of them load at the same time, and the server answers in another order each time. */
class Widget {
	constructor(name) {
		this.name = name;
		this.element = document.createElement('section');
		document.body.append(this.element);
	}
	async start() {
		const items = await getJson(`/api/list?widget=${this.name}`);
		render(this.element, items);
		await Promise.all(items.map((item) => this.loadDetails(item)));
		this.finish();
	}
	async loadDetails(item) {
		try {
			const details = await getJson(`/api/item?id=${item}&widget=${this.name}`);
			this.showDetails(item, details);
		} catch (error) {
			this.showError(item, error);
		}
	}
	showDetails(item, details) {
		this.element.children[item].title = details.id;
	}
	showError(item, error) {
		this.element.children[item].title = error.message;
	}
	finish() {
		this.element.dataset.done = '';
		// The first widget that gets here has to create the labels.
		this.element.ariaLabel = label(this.name);
	}
}

function animate(element, ms) {
	const start = performance.now();
	return new Promise((resolve) => {
		const step = (time) => {
			paint(element, time);
			if (time - start < ms) requestAnimationFrame(step);
			else resolve();
		};
		requestAnimationFrame(step);
	});
}
function paint(element, time) {
	element.style.opacity = `0.${Math.floor(time) % 10}`;
}

function poll(times) {
	return new Promise((resolve) => {
		let count = 0;
		const interval = setInterval(() => {
			checkForNews();
			if (++count < times) return;
			clearInterval(interval);
			resolve();
		}, 7);
	});
}
function checkForNews() {}

async function readStream() {
	const reader = (await fetch('/api/stream')).body.getReader();
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += measureChunk(value);
	}
	return showSize(size);
}
const measureChunk = (chunk) => chunk.length;
const showSize = (size) => size;

function loadImages() {
	return Promise.all(
		[1, 2, 3].map(
			(id) =>
				new Promise((resolve) => {
					const image = new Image();
					image.onload = () => {
						imageLoaded(id);
						resolve();
					};
					image.src = `/api/image?id=${id}`;
				}),
		),
	);
}
function imageLoaded(id) {}

function loadWithXhr() {
	return new Promise((resolve) => {
		const xhr = new XMLHttpRequest();
		xhr.addEventListener('load', () => {
			parse(xhr.responseText);
			resolve();
		});
		xhr.open('GET', '/api/list?widget=xhr');
		xhr.send();
	});
}
const parse = (text) => JSON.parse(text);

function observeSize() {
	return new Promise((resolve) => {
		const observer = new ResizeObserver(() => {
			sizeChanged();
			observer.disconnect();
			resolve();
		});
		observer.observe(document.body);
	});
}
function sizeChanged() {}

function useMessageChannel() {
	return new Promise((resolve) => {
		const { port1, port2 } = new MessageChannel();
		port1.onmessage = ({ data }) => {
			messageReceived(data);
			if (data < 2) return;
			port1.close();
			resolve();
		};
		for (const number of [0, 1, 2]) port2.postMessage(number);
	});
}
function messageReceived(data) {}

async function* loadPages() {
	for (const page of [1, 2]) yield await getJson(`/api/item?id=${page}&widget=pages`);
}
async function showPages() {
	for await (const page of loadPages()) showPage(page);
}
function showPage(page) {}

function askWorker() {
	return new Promise((resolve) => {
		const worker = new Worker('/worker.js');
		worker.onmessage = ({ data }) => {
			showResult(data);
			resolve();
		};
		worker.postMessage([3, 1, 2]);
	});
}
function showResult(result) {}

function showHint() {}
function scheduleHint() {
	const timer = setTimeout(showHint, 20);
	document.addEventListener('keydown', () => clearTimeout(timer));
}

const menu = {
	open() {
		this.load();
		this.isOpen = true;
	},
	async load() {
		this.items = await getJson('/api/list?widget=menu');
		this.draw();
	},
	draw() {},
};
document.querySelector('#open').addEventListener('click', () => menu.open());
document.querySelector('form').addEventListener('reset', () => afterReset());

scheduleHint();
await Promise.all([
	...['a', 'b', 'c'].map((name) => new Widget(name).start()),
	animate(document.body.appendChild(document.createElement('p')), 60),
	poll(3),
	readStream(),
	loadImages(),
	loadWithXhr(),
	observeSize(),
	useMessageChannel(),
	showPages(),
	askWorker(),
	delay(15).then(() => afterDelay()),
]);
finished();

function afterDelay() {}
function afterReset() {}
function finished() {}

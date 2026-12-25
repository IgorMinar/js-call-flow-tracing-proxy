import { createElement, memo, startTransition, useDeferredValue, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

/** Slow enough that React has to interrupt its work several times. */
const Row = memo(function Row({ id, filter }) {
	let sum = 0;
	for (let i = 0; i < 20_000; i++) sum += Math.sqrt(i * id);
	return createElement('li', null, `${filter} ${id} ${sum > 0}`);
});

function List({ filter }) {
	const rows = Array.from({ length: 400 }, (_, id) => createElement(Row, { key: id, id, filter }));
	return createElement('ul', null, rows);
}

function App() {
	const [filter, setFilter] = useState('');
	const [items, setItems] = useState(null);
	const deferredFilter = useDeferredValue(filter);
	useEffect(() => {
		loadItems().then((items) => startTransition(() => setItems(items)));
	}, []);
	useEffect(() => {
		if (items) startTransition(() => setFilter('ready'));
	}, [items]);
	return createElement('div', null, createElement('p', null, filter), createElement(List, { filter: deferredFilter }));
}

async function loadItems() {
	const response = await fetch('/api/list?widget=react');
	return response.json();
}

createRoot(document.querySelector('#root')).render(createElement(App));

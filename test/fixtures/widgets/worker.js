function sort(numbers) {
	return numbers.sort((a, b) => a - b);
}
onmessage = ({ data }) => {
	postMessage(sort(data));
};

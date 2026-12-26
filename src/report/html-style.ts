/** The style of the HTML report. */
export const STYLE = `
:root {
	color-scheme: light dark;
	--text: light-dark(#1b1e21, #e7e9ec);
	--muted: light-dark(#565e66, #a5adb6);
	--background: light-dark(#ffffff, #15171a);
	--panel: light-dark(#f5f6f8, #1e2125);
	--line: light-dark(#d6dade, #383e45);
	--link: light-dark(#0b57a8, #8fc4ff);
	--a: light-dark(#a03c00, #ffb27d);
	--b: light-dark(#0b57a8, #8fc4ff);
	--a-line: light-dark(#fdf0e6, #2f2119);
	--b-line: light-dark(#e8f2fd, #18273a);
	--a-delta: light-dark(#fbd0ae, #74380f);
	--b-delta: light-dark(#bcdcfb, #1c4c7d);
	--good: light-dark(#17672f, #7fdc9c);
	--bad: light-dark(#ab1f16, #ff9f97);
	--unsure: light-dark(#775000, #f2c766);
	--marked-line: light-dark(#fff6d1, #35300f);
	--mark: light-dark(#ffd84d, #ffd84d);
}
* {
	box-sizing: border-box;
}
body {
	max-width: 66rem;
	margin: 0 auto;
	padding: 0 1rem 6rem;
	color: var(--text);
	background: var(--background);
	font: 1rem/1.55 system-ui, sans-serif;
	overflow-wrap: anywhere;
}
header {
	display: grid;
	grid-template-columns: auto minmax(0, 1fr);
	column-gap: 1.1rem;
	padding: 1.5rem 0 1.25rem;
	border-bottom: 1px solid var(--line);
}
header p {
	margin: 0;
}
header .kind {
	font-size: 1.15rem;
	font-weight: 600;
}
header .sides {
	grid-column: 1 / -1;
	margin: 1.25rem 0 0;
}
.logo {
	width: 5rem;
	height: 5rem;
}
.logo .a {
	fill: var(--a);
}
.logo .b {
	fill: var(--b);
}
h1 {
	margin: 0 0 0.15rem;
	font-size: 2.1rem;
	line-height: 1.3;
}
h2 {
	margin: 0 0 0.75rem;
	font-size: 1.5rem;
	line-height: 1.3;
}
h3 {
	margin: 1.5rem 0 0.4rem;
	font-size: 1.2rem;
	line-height: 1.35;
}
h4 {
	margin: 1.25rem 0 0.4rem;
	font-size: 1rem;
}
h5 {
	margin: 1.75rem 0 0.4rem;
	font-size: 1rem;
}
p {
	margin: 0.4rem 0;
}
a {
	color: var(--link);
}
code {
	font: 0.9em/1.5 ui-monospace, Menlo, Consolas, monospace;
}
:focus-visible {
	outline: 2px solid var(--link);
	outline-offset: 2px;
}
button,
select,
input {
	font: inherit;
	color: inherit;
}
button,
select,
input[type='search'] {
	min-height: 2.25rem;
	padding: 0.25rem 0.7rem;
	border: 1px solid var(--muted);
	border-radius: 0.4rem;
	background: var(--background);
}
button {
	cursor: pointer;
}
main > section {
	margin-top: 2rem;
}
main > section + section {
	margin-top: 4rem;
	padding-top: 2rem;
	border-top: 1px solid var(--line);
}
[id] {
	scroll-margin-top: 1rem;
}
.muted,
.anonymous {
	color: var(--muted);
}
.muted {
	font-size: 0.9rem;
}
a.place {
	color: inherit;
	text-decoration: underline dotted;
	text-underline-offset: 0.2em;
}
a.place:hover {
	color: var(--link);
	text-decoration-style: solid;
}
.tooltip {
	position: absolute;
	z-index: 2;
	max-width: calc(100vw - 0.5rem);
	padding: 0.3rem 0.6rem;
	border-radius: 0.3rem;
	color: var(--background);
	background: var(--text);
	font: 0.8rem/1.5 ui-monospace, Menlo, Consolas, monospace;
	white-space: pre-wrap;
}
.headline {
	margin-bottom: 0.6rem;
	font-size: 1.15rem;
	font-weight: 600;
}
.verdict {
	margin-left: 0.4rem;
	padding: 0.15rem 0.6rem;
	border: 1px solid;
	border-radius: 1rem;
	font-size: 0.9rem;
	font-weight: 600;
	vertical-align: middle;
	white-space: nowrap;
}
.verdict.equivalent {
	color: var(--good);
}
.verdict.diverged {
	color: var(--bad);
}
.verdict.inconclusive {
	color: var(--unsure);
}

/* The table of contents: a bar at the top of the screen that opens, or a column if there's room */
nav {
	position: sticky;
	top: 0;
	z-index: 1;
	margin: 0 -1rem;
	border-bottom: 1px solid var(--line);
	background: var(--background);
	font-size: 0.9rem;
}
nav .bar {
	display: flex;
	align-items: center;
	gap: 0.75rem;
	padding: 0.4rem 1rem;
}
nav .current {
	min-width: 0;
	overflow: hidden;
	color: var(--muted);
	text-overflow: ellipsis;
	white-space: nowrap;
}
nav .bar button::after {
	content: ' \\25BE';
}
nav ul,
nav ol {
	margin: 0;
	padding: 0;
	list-style: none;
}
nav > ul {
	display: none;
	max-height: 70vh;
	padding: 0 1rem 0.75rem;
	overflow-y: auto;
}
nav .bar:has([aria-expanded='true']) + ul {
	display: block;
}
nav a {
	display: block;
	padding: 0.25rem 0.5rem;
	border-left: 2px solid var(--line);
	overflow: hidden;
	color: var(--text);
	text-decoration: none;
	text-overflow: ellipsis;
	white-space: nowrap;
}
nav a:focus-visible {
	outline-offset: -2px;
}
nav a:hover {
	color: var(--link);
	text-decoration: underline;
}
nav a[aria-current] {
	border-color: var(--link);
	color: var(--link);
	background: var(--panel);
	font-weight: 600;
}
nav ol a,
nav ol .muted {
	padding-left: 1.1rem;
}
nav .index {
	margin-right: 0.4rem;
	color: var(--muted);
	font-weight: 400;
}
@media (max-width: 71.99rem) {
	[id] {
		scroll-margin-top: 4rem;
	}
}
@media (min-width: 72rem) {
	body {
		max-width: 80rem;
	}
	body:has(nav) {
		display: grid;
		grid-template-columns: 11.5rem minmax(0, 1fr);
		column-gap: 2rem;
	}
	header {
		grid-column: 1 / -1;
	}
	nav {
		align-self: start;
		margin: 2rem 0 0;
		border: 0;
	}
	nav .bar {
		display: none;
	}
	nav > ul {
		display: block;
		max-height: 100vh;
		padding: 0.75rem 0;
	}
}

/* A and B */
.sides {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr));
	gap: 0.75rem;
	margin: 0.75rem 0;
}
.side {
	min-width: 0;
	padding: 0.7rem 0.9rem;
	border-left: 4px solid var(--a);
	border-radius: 0.3rem;
	background: var(--panel);
}
.side.b {
	border-color: var(--b);
}
.side h2,
.side h4 {
	margin: 0;
	font-size: 1rem;
}
.version {
	padding: 0 0.4em;
	border-radius: 0.25rem;
	color: var(--a);
	background: var(--a-line);
	font-weight: 700;
	-webkit-box-decoration-break: clone;
	box-decoration-break: clone;
}
.version.b {
	color: var(--b);
	background: var(--b-line);
}
.change .version,
table.steps .version {
	padding: 0;
	background: none;
}

/* What differs */
.delta {
	padding: 0.05em 0.3em;
	border-radius: 0.2rem;
	background: var(--a-delta);
	font-weight: 700;
	-webkit-box-decoration-break: clone;
	box-decoration-break: clone;
}
.delta.b {
	background: var(--b-delta);
}
.change {
	display: grid;
	grid-template-columns: 3.5rem minmax(0, 1fr);
	font: 0.875rem/1.6 ui-monospace, Menlo, Consolas, monospace;
	white-space: pre-wrap;
	padding: 0.3rem 0.5rem 0.3rem 0;
	border-left: 3px solid var(--a);
	background: var(--a-line);
}
.change.b {
	border-color: var(--b);
	background: var(--b-line);
}
.change code {
	font: inherit;
}
.change .sign {
	padding-right: 0.8rem;
	color: var(--a);
	font-weight: 700;
	text-align: right;
	user-select: none;
}
.change.b .sign {
	color: var(--b);
}
.change ul {
	margin: 0;
	padding-left: 1.2rem;
}
.diff figcaption {
	display: flex;
	flex-wrap: wrap;
	justify-content: space-between;
	gap: 0 1rem;
	font-size: 1rem;
}
.diff .origin {
	font-size: 0.85rem;
}
.source .changes {
	margin: 0.2rem 0;
}
.value {
	margin: 0.75rem 0 1.5rem;
}
.value .changes {
	overflow: hidden;
	border-radius: 0.4rem;
}
.value .change {
	grid-template-columns: 2rem minmax(0, 1fr);
}

/* Call stacks and trees */
.stack {
	margin: 0.4rem 0;
	padding: 0;
	list-style: none;
}
.stack li {
	padding: 0.15rem 0.5rem 0.15rem 1.4rem;
}
.stack .call {
	display: flex;
	flex-wrap: wrap;
	align-items: baseline;
	justify-content: space-between;
	column-gap: 1.5rem;
}
.stack .call:hover {
	background: var(--panel);
}
/* The function with the difference, marked like the one in which a debugger has stopped. */
.stack [aria-current] {
	position: relative;
	background: var(--marked-line);
}
.stack [aria-current]::before {
	content: '\\25B8' / '';
	position: absolute;
	left: 0.35rem;
}
.stack .async {
	display: flex;
	align-items: center;
	gap: 0.6rem;
	margin: 0.35rem 0;
	padding-left: 0;
	color: var(--muted);
	font-size: 0.9rem;
}
.stack .async::before,
.stack .async::after {
	content: '';
	flex: 1 0 0.9rem;
	border-top: 1px solid var(--line);
}
.stack .async::before {
	flex: 0 0 0.9rem;
}
.stack .cause,
.tree .cause > .row {
	font-style: italic;
}
.tree {
	overflow-x: auto;
}
.tree ul {
	margin: 0;
	padding: 0;
	list-style: none;
}
.tree li {
	position: relative;
	min-width: 12rem;
	padding: 0.1rem 0 0.1rem 1.5rem;
}
.toggle {
	position: absolute;
	left: 0;
	min-height: 1.5rem;
	width: 1.5rem;
	padding: 0;
	border: 0;
	background: none;
	font-size: 1.2rem;
	line-height: 1.5rem;
}
.toggle::before {
	content: '\\25B8';
}
.toggle[aria-expanded='true']::before {
	content: '\\25BE';
}
.row.different {
	display: inline-block;
	padding: 0.1rem 0.3rem;
	border-radius: 0.25rem;
	background: var(--marked-line);
}

/* Source code */
figure {
	margin: 0.4rem 0;
}
figcaption {
	margin-bottom: 0.3rem;
	font-size: 0.85rem;
}
table.steps {
	width: 100%;
	border-collapse: collapse;
}
table.steps th,
table.steps td {
	width: 40%;
	padding: 0.35rem 0.6rem;
	border-bottom: 1px solid var(--line);
	text-align: left;
	vertical-align: top;
	overflow-wrap: anywhere;
}
table.steps th:first-child {
	width: 20%;
	font-weight: 600;
}
table.steps td.a {
	background: var(--a-line);
}
table.steps td.b {
	background: var(--b-line);
}
table.steps .equal > * {
	color: var(--muted);
	font-weight: 400;
}
pre.test {
	padding: 0.6rem;
	border: 1px solid var(--line);
	border-radius: 0.4rem;
	background: var(--panel);
	overflow-x: auto;
	tab-size: 2;
}
.issue {
	margin: 1rem 0;
}
.issue textarea {
	display: block;
	box-sizing: border-box;
	width: 100%;
	margin-top: 0.6rem;
	font: 0.85rem ui-monospace, monospace;
}
.source {
	padding: 0.4rem 0;
	border: 1px solid var(--line);
	border-radius: 0.4rem;
	background: var(--panel);
	tab-size: 2;
}
.source .line {
	display: grid;
	grid-template-columns: 3.5rem minmax(0, 1fr);
	border-left: 3px solid transparent;
}
.source .number {
	padding-right: 0.8rem;
	color: var(--muted);
	font: 0.8rem/1.7 ui-monospace, Menlo, Consolas, monospace;
	text-align: right;
	user-select: none;
}
.source .line code {
	padding-right: 0.5rem;
	font-size: 0.85rem;
	line-height: 1.6;
	white-space: pre-wrap;
}
.source .marked {
	border-color: var(--unsure);
	background: var(--marked-line);
}
.source .gap {
	margin: 0.5rem 1rem;
	color: var(--muted);
	font-size: 0.85rem;
	font-style: italic;
}
mark {
	border-radius: 0.15rem;
	color: #1b1e21;
	background: var(--mark);
}

/* Lists that open */
summary {
	padding: 0.5rem 0;
	cursor: pointer;
}
summary h3,
summary h4 {
	display: inline;
	margin: 0;
	font-size: 1rem;
	font-weight: 600;
}
.group {
	margin: 3rem 0 1rem;
}
.group h3,
.group p {
	margin: 0;
}
.more-about {
	margin: 0.5rem 0;
}
.file-name {
	color: var(--muted);
	font-size: 0.8rem;
}
section > details {
	border-top: 1px solid var(--line);
}

/* Each difference is a card, so that it's clear where it starts and ends. An open one has more space around it. */
.finding {
	margin: 0.6rem 0;
	border: 1px solid var(--line);
	border-radius: 0.6rem;
}
.finding[open] {
	margin: 0.6rem 0 2.5rem;
	border-color: var(--muted);
}
.finding > summary {
	display: grid;
	grid-template-columns: 1rem auto minmax(0, 1fr);
	gap: 0 0.5rem;
	padding: 0.7rem 1rem;
	border-radius: 0.6rem;
	background: var(--panel);
	list-style: none;
}
.finding > summary::-webkit-details-marker {
	display: none;
}
.finding > summary::before {
	content: '\\25B8';
}
.finding[open] > summary::before {
	content: '\\25BE';
}
.finding[open] > summary {
	border-bottom: 1px solid var(--line);
	border-radius: 0.6rem 0.6rem 0 0;
}
.finding .index {
	color: var(--muted);
	font-weight: 600;
}
.finding .body {
	padding: 0.75rem 1rem 1rem;
}
.tag {
	display: inline-block;
	margin: 0 0.15rem;
	padding: 0 0.5rem;
	border: 1px solid var(--line);
	border-radius: 1rem;
	font-size: 0.8rem;
	font-weight: 400;
}
.findings > button {
	margin-top: 0.75rem;
}
.ignored {
	margin-bottom: 1rem;
}
.filters {
	display: flex;
	flex-wrap: wrap;
	align-items: end;
	gap: 0.6rem 1rem;
	margin-bottom: 0.6rem;
}
.filters > div {
	max-width: 100%;
}
.filters > div > label {
	display: block;
	font-size: 0.9rem;
}
.filters select,
.filters input[type='search'] {
	max-width: 100%;
}
.check {
	display: flex;
	align-items: center;
	gap: 0.4rem;
	min-height: 2.25rem;
}
.check input {
	width: 1.1rem;
	height: 1.1rem;
}
`;

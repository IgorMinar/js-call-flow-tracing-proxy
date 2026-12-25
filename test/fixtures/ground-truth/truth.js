// The ground truth, which isn't instrumented. `hit('name')` is the first statement of each function of the application.
self.__truth = [];
const isFrame = self.parent !== undefined && self.parent !== self;
const calls = isFrame ? self.parent.__truth : self.__truth;
self.hit = function hit(name) {
	calls.push(name);
};

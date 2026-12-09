// A compile-time guard for a value a union says cannot reach here.
//
// Why it is not inlined where it is used: the value it protects is a union that lives in
// another module (RefundProviderReading, processRefund.ts), so the guard belongs beside the
// other order-service guards in this directory rather than in the one file that happens to
// switch on it today. The next reader that switches on a union gets the same protection by
// importing this.
//
// What it is for, in the words of the defect it prevents: a chain of if-statements over a
// union that ends in a default answer is a union member away from answering that default
// for a state nobody wrote. refundOutcome ended in `return { kind: "none" }` - the answer
// "nothing came back" - so a state added to the reading without an arm would have
// completed an order on an answer no writer produced, which is row 1168's failure mode with
// no compiler error and no test. A switch with this in its default turns that into a type
// error: the parameter is `never`, so anything still possible there does not compile.
//
// The throw is the runtime half of the same statement, for a caller that reaches it through
// a value cast to the union. It is unreachable by construction, and it refuses rather than
// returning an answer.
export const assertNever = (value: never): never => {
  throw new Error(`Unhandled value: ${JSON.stringify(value)}`);
};

/* The one clock shared by hydrate issue stamps and pin settle stamps (and pin
   request `seq`s), so their order is comparable (#5269). Reducers never call
   it: callers pass stamps in, which keeps the reducers pure. */
let stamp = 0;

export function nextVoicesStamp(): number {
  return ++stamp;
}

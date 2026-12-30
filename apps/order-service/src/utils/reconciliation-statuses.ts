// The statuses an order can carry a reconciliation stamp in.
//
// The list itself lives in packages/utils, because the queue screen asks the same question the
// clear action's claim answers and cannot import this service: it decides whether to offer a
// control that presses that action, and a screen that cannot read the list can only guess.
//
// The reason it is one list has not changed. The webhook stamps an order it could not complete and
// keeps the status it read the order in; the admin clear action completes from exactly those
// statuses. While the two were separate literals nothing tied them together, so a third status in
// the writer would have left the clearer refusing every order stamped in it: the stamp visible, the
// button offered, and the only answer "no longer waiting to be completed".
export {
  STAMPED_ORDER_STATUSES,
  stampedOrderStatuses,
} from "@packages/utils/reconciliation-statuses";

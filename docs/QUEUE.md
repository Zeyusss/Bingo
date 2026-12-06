# Queue

Open work by scope, and what has landed. Updated as work moves. Heads are the commit each PR was last read at.

## Orders and payments
- #658 help request notify sweep (row 359), head 561b881e, waiting on review
- #669 recovery email attempts (row 393), head 5d8df9fe, held for a lint fix
- #676 seller payments net of refunds (row 407), head 731f02a0, waiting on review
- #678 admin payments fee and seller share (row 408), head 31205a99, stacked on #676, waiting on review
- #682 cart reminder lease release (row 406 follow-up), head d3e8271b
- #688 seller discount codes count (row 426), head 7061db78, cleared
- #696 seller conversion rate (row 409), head f3c7aff9

## Core services
- #670 ratings refresh (row 397), head 4f6b8786
- #677 recommendation shelf (rows 370, 371, 373, 374), head 28af9216, waiting on review
- #680 log consumer retry (row 402), head 81fcc5ef, cleared
- #687 job record write failures (row 402), head d4fc6861
- #690 abandoned-order cleanup clock (row 40x), head 4ea1ed08
- #691 unread count and presence read (rows 384, 387), head 8a06d453, needs a code edit
- #702 badge clear budget (row 386), head 91c94392, cleared
- #703 test:unit Node guard, head 9631f625, cleared
- #704 job runs read back (row 402), head 865e30f3, cleared, conflicts with master in one import block

## Frontend
- #671 public author type (row 368), head b75def75
- #681 public byline from the shared view (row 379), head f6c392b3, cleared
- #683 seller status filter (row 421), head 65412017
- #685 admin publish guard (row 378), head 7dc07eca
- #686 blog image ownership check (row 380 follow-up), head 37ba6d8a
- #689 post comments pagination (row 377), head 880fb4fd, cleared, conflicts with master in the blog page
- #692 seller session recovery notice (row 308), head 642f93bc
- #694 keep words apart when tags are stripped (row 388), head 9911a445, cleared
- #698 count and noun agree (row 389), head b266aceb, cleared

## Docs
- #708 docs/WORKFLOW.md, head a0a9eaf4

## Landed on master since the evening restart
- #632 row 279 reconciliation queue
- #667 row 396 COD receipt page
- #668 row 375 comment count
- #679 row 406 cron claim
- #684 row 299 cookie parser scoping
- #693 row 410 checkout funnel
- #701 row 418 Cairo day
- #705 typecheck job
- #706 row 475 webhook lost claim
- #707 row 473 cleanup spec

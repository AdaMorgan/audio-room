/* Single-threaded replacement for tor's src/lib/evloop/workqueue.c: jobs run one at a time from the event loop. */
#include "orconfig.h"
#include "lib/evloop/compat_libevent.h"
#include "lib/evloop/workqueue.h"
#include "lib/malloc/malloc.h"
#include <event2/event.h>
struct workqueue_entry_t { workqueue_entry_t *next; workqueue_priority_t prio; workqueue_reply_t (*fn)(void *, void *); void (*reply)(void *); void *arg; };
struct replyqueue_t { int unused; };
struct threadpool_t { replyqueue_t *rq; void *state; void (*free_state)(void *); workqueue_entry_t *first; struct event *ev; void (*cb)(threadpool_t *); };
static threadpool_t *the_pool;
static void run_one(evutil_socket_t s, short what, void *arg) {
  threadpool_t *tp = arg; workqueue_entry_t *w = tp->first; (void)s; (void)what;
  if (!w) return;
  tp->first = w->next;
  w->fn(tp->state, w->arg); w->reply(w->arg); tor_free(w);
  if (tp->cb) tp->cb(tp);
  if (tp->first) event_active(tp->ev, EV_TIMEOUT, 1);
}
workqueue_entry_t *threadpool_queue_work_priority(threadpool_t *tp, workqueue_priority_t prio, workqueue_reply_t (*fn)(void *, void *), void (*reply)(void *), void *arg) {
  workqueue_entry_t *w = tor_malloc_zero(sizeof(*w)), **at = &tp->first;
  w->prio = prio; w->fn = fn; w->reply = reply; w->arg = arg;
  while (*at && (*at)->prio <= prio) at = &(*at)->next;
  w->next = *at; *at = w;
  if (tp->ev) event_active(tp->ev, EV_TIMEOUT, 1);
  return w;
}
workqueue_entry_t *threadpool_queue_work(threadpool_t *tp, workqueue_reply_t (*fn)(void *, void *), void (*reply)(void *), void *arg) { return threadpool_queue_work_priority(tp, WQ_PRI_HIGH, fn, reply, arg); }
int threadpool_queue_update(threadpool_t *tp, void *(*dup_fn)(void *), workqueue_reply_t (*fn)(void *, void *), void (*free_fn)(void *), void *arg) { (void)free_fn; fn(tp->state, dup_fn ? dup_fn(arg) : arg); return 0; }
void *workqueue_entry_cancel(workqueue_entry_t *w) {
  for (workqueue_entry_t **at = &the_pool->first; *at; at = &(*at)->next) if (*at == w) { void *arg = w->arg; *at = w->next; tor_free(w); return arg; }
  return NULL;
}
threadpool_t *threadpool_new(int n, replyqueue_t *rq, void *(*new_state)(void *), void (*free_state)(void *), void *arg) { threadpool_t *tp = tor_malloc_zero(sizeof(*tp)); (void)n; tp->rq = rq; tp->state = new_state(arg); tp->free_state = free_state; return the_pool = tp; }
void threadpool_free_(threadpool_t *tp) { if (!tp) return; if (tp->ev) tor_event_free(tp->ev); while (tp->first) { workqueue_entry_t *w = tp->first; tp->first = w->next; tor_free(w); } tp->free_state(tp->state); tor_free(tp->rq); tor_free(tp); the_pool = NULL; }
replyqueue_t *threadpool_get_replyqueue(threadpool_t *tp) { return tp->rq; }
replyqueue_t *replyqueue_new(uint32_t flags) { (void)flags; return tor_malloc_zero(sizeof(replyqueue_t)); }
void replyqueue_process(replyqueue_t *q) { (void)q; }
int threadpool_register_reply_event(threadpool_t *tp, void (*cb)(threadpool_t *)) { tp->cb = cb; tp->ev = tor_event_new(tor_libevent_get_base(), -1, 0, run_one, tp); if (tp->first) event_active(tp->ev, EV_TIMEOUT, 1); return tp->ev ? 0 : -1; }
unsigned int threadpool_get_n_threads(threadpool_t *tp) { (void)tp; return 1; }

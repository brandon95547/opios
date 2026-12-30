# Scheduled sends

## Context

A message could only be sent by hand. A weekly newsletter needs to go out on its own, without a
second kind of message beside drafts.

## Choice

- A schedule is columns on a draft (`schedule_at`, `schedule_repeat`, `schedule_time`,
  `schedule_zone`, `schedule_note`), not a new status. A draft with `schedule_at` set is scheduled,
  and is locked until the schedule is cancelled.
- A one-off sends the draft itself. A weekly schedule stays on the draft and sends a copy each
  week with the updates no newsletter has carried yet; a week with none is skipped.
- The running app checks every 30 seconds. A time missed by more than six hours is not sent.

## Why

The status column has a fixed list, so a new value would mean rebuilding the table. Copies give
each week its own report and leave one place to change what goes out. Sending something days late
is worse than not sending it.

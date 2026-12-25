---
id: 0034
title: Keep the shell in a directory, not at a path
status: accepted
date: 2026-12-25
---

# 0034 — Keep the shell in a directory, not at a path

## Context

The shell read paths as text: it joined an operand to the session's `cwd` and
folded every `..`. A process does neither. With `ln -s d/s sub`, `sub/..` is `d`,
and a process whose directory was renamed is still in it. As text both name
another file, which a command then reads, overwrites, or removes without an
error. A database written by this version must also stay usable by a release that
knows only `shell_sessions`.

## Decision

We will resolve an operand physically when its turn comes, and keep the working
directory as an inode beside the text of `$PWD`.

- `Filesystem.directory(at, near?)` finds a directory by a path or by its inode.
  Inodes are never used again, so one cannot lead to a new directory of the same
  name.
- A run looks its directory up when it first needs it, and at the latest before
  something may move or remove one. After that only a rename or a removal of a name
  in its path makes it look again.
- The inode is stored in `shell_directories`, valid only for the `rev` of its
  `shell_sessions` row. The schema version stays: an older release ignores the
  table, and its `cd` raises `rev`, which voids the row.
- A session gets a row by its first `cd`, or by a run after which the path of its
  directory leads elsewhere. The second only adds a row: one that is there was written
  by a newer holder of the session.
- A path that leads nowhere is a value every filesystem call refuses. It cannot be
  mistaken for a path that is only missing.

What a user sees is in
[`reference/shell.md`](../reference/shell.md#paths-and-the-working-directory).

## Consequences

- `rm`, `mv`, and `cp` can take their operands one after another, as the GNU tools
  do, because an operand is resolved after the ones before it have been done.
- A run with a relative path costs one more operation. A rename costs none unless it
  touches a name in the path of the working directory.
- A session without a row pays one lookup before a removal or a copy, and one after the
  run when its path has a link or its directory may have moved.
- Two shells of one session share what is stored, not what each has read. One that read
  the session before it had a row follows the path in its next run.
- `Filesystem` has one more method that every implementation must provide.
- A command must not join an operand to `context.cwd`.

## Alternatives considered

- **Store the real path instead of the inode.** It is right after a link was
  replaced and wrong after a rename: a new directory can have the old path.
- **Raise the schema version.** A release that knows only the previous one refuses to
  open the database, so a rollback would lose every session.
- **Refuse a `..` behind a link.** It breaks scripts that work today, and does not help
  a working directory that moves.

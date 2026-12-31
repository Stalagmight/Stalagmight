---
title: SpeleoDB editing and offline copies
description: "How SpeleoDB project permissions, single-collaborator editing, downloaded local copies, offline reading and multi-account ownership protect shared cave surveys."
order: 4
feature: speleodb
tags: [speleodb, collaboration, permissions, offline, local-copies]
related:
  - workspace-modes-and-read-only.md
  - sections-shots-stations.md
---

# SpeleoDB editing and offline copies

When several divers survey the same cave system, two people editing the same
project at once would leave conflicting versions to reconcile. SpeleoDB avoids
this by combining **permissions**, **single-collaborator editing** (only one
person can have a project open for editing at any given time), and per-account
**downloaded copies** on your computer.

## Permissions and opening a project for editing

Editing a SpeleoDB project in Stalagmight requires three things at once: an
active connection, write permission on that project, and having the project
open for editing under your account.

- **Permissions** are managed on the SpeleoDB website. If your account only
  has viewing rights, Stalagmight opens the project with *"Read-only - your
  SpeleoDB access does not allow editing."*
- **One editor at a time:** Only one collaborator can edit a shared project at
  any given time. Opening a project while signed in automatically opens it for
  editing if nobody else is working on it. If a teammate is already editing it,
  Stalagmight names them (*"Currently being edited by ..."*) and opens the
  project read-only so you can still inspect, measure or plan dives while they
  finish.
- **No automatic timeout:** SpeleoDB never closes an editing session on a
  timer. If Stalagmight closes unexpectedly or you go offline while a project
  is open for editing, it stays open for editing under your account until you
  reconnect (when Stalagmight offers to continue or finish editing) or end the
  session on the SpeleoDB website.
- **Using the same account on two computers:** If your own account already has
  the project open for editing from another computer or an earlier session,
  Stalagmight opens the copy read-only so you do not edit over another open
  session by accident; click **Resume editing** in the **SpeleoDB** tab to
  take over editing on this computer.

If your editing session is ended elsewhere or another collaborator starts
editing while you are working, Stalagmight stops editing immediately, keeps
every change you already made on your computer, and notifies you so nothing is
lost silently.

## Downloaded copies and offline access

Every SpeleoDB project you open is cached as a downloaded copy on your
computer. How Stalagmight uses that copy depends on whether you are online:

- **While signed in and online:** opening a project always checks SpeleoDB for
  a newer revision before enabling editing. If you have un-uploaded local
  edits and a newer server version exists, Stalagmight asks before replacing
  your work rather than overwriting it silently.
- **While signed out or with no internet:** a previously downloaded copy opens
  read-only (*"Read-only copy - connect to SpeleoDB to edit"*) with your
  un-uploaded local edits intact, without trying to open it for editing. If a
  project is already open for editing under your account and your internet
  drops mid-session, you can keep editing and saving locally, then upload once
  you reconnect.
- **Before heading to a remote site:** open each project you need while online
  so its copy is downloaded on your laptop for offline viewing and dive
  planning. If you intend to enter new survey shots offline, leave that one
  project open with **You are editing** active before going offline: closing
  or switching away from a project with no un-uploaded edits ends its editing
  session, and reopening any cached copy while offline is always read-only.

Signing in later does not automatically switch a read-only copy that is
already open into editing mode: click **Resume editing** in the **SpeleoDB**
tab to check for updates and open it for editing.

## Sharing one computer between accounts

Stalagmight tracks which SpeleoDB account created un-uploaded edits on each
downloaded copy. While connected, the start screen shows your account's
downloaded copies alongside your server projects; while disconnected, it lists
every downloaded copy on the machine read-only.

If diver A leaves un-uploaded edits on a shared expedition laptop and diver B
later signs in on the same machine, Stalagmight protects diver A's work:

- Diver B cannot open that copy for editing or upload diver A's changes under
  diver B's account.
- Opening that project warns whose un-uploaded changes are on disk and lets
  diver B open the copy read-only (and save a copy if needed), cancel, or
  explicitly discard those changes after confirmation to load the server copy.

## Removing downloaded copies

To free disk space on your computer without touching the project on SpeleoDB,
either right-click a project card on the start screen and choose **Remove
local copy...**, or open **Settings > SpeleoDB** and click **Purge all cached
files** under **Downloaded projects**:

- Removing a copy never deletes the project on SpeleoDB; opening it later
  downloads it again.
- While signed in, purging removes only your account's downloaded copies, ends
  any active editing sessions on those copies so teammates can edit them, and
  leaves the currently open project untouched. While signed out, purging
  covers every account's downloaded copies on the computer and cannot end
  active editing sessions on SpeleoDB.
- If any copy holds un-uploaded changes, Stalagmight lists those copies first
  and offers **Keep those, remove the rest** as the safe default (deleting
  them requires a second confirmation).

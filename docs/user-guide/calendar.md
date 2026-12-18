# Calendar and deadlines

Open in LegalWork: [Calendar](legalwork://app/calendar).

Use Calendar to see when work is due and keep deadline records with their supporting context. Connected Google and Outlook calendars can appear alongside project work. [Scheduled tasks](scheduled-tasks.md) start assistant runs separately.

## Find and read the calendar

Open **Calendar** in the main navigation for the combined view, or a project's **Calendar** for that project's entries. The combined view includes accessible local/shared projects and dated Inbox tasks. Use **Connected calendars** to show or hide calendars from your connected Google and Outlook accounts. To connect an account, open **Add > Plugins**, select **Google Calendar** or **Outlook Calendar**, and complete the connection.

Choose **Day**, **Week**, **Month** or **Agenda**. Week is the initial view. Scroll horizontally in Week to move continuously into earlier or later weeks. The arrow buttons and **Today** remain available. Move between dates or return to today, and use the filters to narrow the displayed work. Opening a task opens its normal task detail without turning it into a separate deadline. A task without a date will not appear as a dated entry. In a project's **Project details** sidebar, select the deadline under **Next deadline** to open the next active deadline within 90 days. Choose **+ > More > Calendar** in the workspace tab bar to open the project calendar.

In Day and Week, use **−** and **+** beside the time-zone label, pinch on the trackpad, or hold Ctrl/Cmd while scrolling to zoom the time scale. Short blocks retain their readable minimum height; longer blocks grow with their actual duration. Zoom changes the display only and is remembered between visits. Ordinary scrolling still moves through the day.

Loaded date ranges stay cached in memory for the app session without a time limit, so reopening Calendar or revisiting a loaded week displays events immediately. A successful refresh or sync replaces the cached data. Events refresh in the background every minute while Calendar is open. **Refresh** checks for changes immediately. A refresh failure leaves previously loaded events visible and shows an alert. Closing the app, signing out or changing the connected account clears its cache.

Open a connected event to read its full description, dates and times, time zone, location, organizer, attendees and responses, recurrence and reminders when provided. Meeting links, description links and supplied attachment links are clickable. Outlook attachments that are only identified as present can be viewed with **Open in Outlook Calendar**. The preview groups the schedule, location, organizer, reminders and files alongside the description. **Repeats** shows the interval, selected weekdays and end condition when the source supplies the rule. For rules not supplied with an occurrence, use the source calendar to inspect the full schedule. Choose **Show all** to expand a long attendee list. The preview scrolls to keep every detail accessible. Personal calendar events remain associated with their connected account and calendar.

## Add, change or delete Google and Outlook events

You can work on events in a connected Google or Outlook calendar directly from Calendar, without opening the calendar app. This works for every calendar the account may change (calendars you own or were given edit access to). Holiday calendars, subscriptions and calendars shared with you read-only stay view-only; their events say **This calendar is read-only here** and keep **Open in Google Calendar** or **Open in Outlook Calendar**.

**Add an event**

1. In the day or week view, click an empty time or drag over a time range. You can also choose **Create** at the top, or the **+** next to a day.
2. In the **Calendar** chip, choose the Google or Outlook calendar. The same list also has your projects; choosing a project turns the entry into a LegalWork deadline and keeps the title, notes and date you entered.
3. Enter the title and, if useful, notes and a location. Set the date and the start and end time, or choose **All day** and set the first and last day. An end time earlier than the start moves the end to the next day.
4. Choose a reminder, or keep **Calendar default** to use the calendar's own setting. Outlook allows one reminder per event. If the selected calendar supports **Google Meet** or **Microsoft Teams**, the meeting link is on by default for new events. Select the highlighted option to turn it off.
5. Choose **Create**. The event appears right away and is saved in the provider calendar.

A project is never required. Calendar remembers the calendar you used last and offers it next time.

**Move an event**

In **Day** or **Week**, drag an editable event to another time. Times move in 15-minute steps and the duration stays the same. In **Week**, drag an all-day event along the all-day row to change its date. In **Month**, drag an event to another day to keep its original time. Press Escape before dropping to cancel.

Dropping a single event without guests saves the new time immediately. For events with guests or a repeating schedule, check the proposed time, select the series and guest options where available, then choose **Save**. **Cancel** keeps the original time. You can also use **Edit** to set an exact time.

**Change an event**

1. Open the event and choose **Edit**.
2. Change the title, notes, location, date and time, all-day setting or reminder, then choose **Save**.
3. For a repeating event, **Applies to** asks whether the change is for **This event** or **All events in the series**. Moving one event of a series by an hour or a day moves every event of the series by the same amount. Switching a whole series between all-day and timed is done in the calendar app.

If the event has guests and you are the organizer, Google asks whether to **Send the change to** the guests (off by default). Outlook sends the change to the guests itself, and the form says so.

If someone else changed the event in the meantime, LegalWork does not overwrite it. Close the event, open it again and repeat your change on the latest version.

**Delete an event**

1. Open the event and choose **Delete event**, or select the event in the calendar and press Delete.
2. Confirm in the dialog. For a repeating event, choose **This event** or **All events in the series**.
3. If you are the organizer and the event has guests, Google lets you choose whether to **Send a cancellation**. Outlook always sends the guests a cancellation when the organizer deletes a meeting.

For an event you were invited to, LegalWork offers **Remove from my calendar** instead. It only removes your copy; the meeting stays in place for the organizer and the other guests. Only the organizer can change an invitation's details.

LegalWork can't undo a deletion.

**If changes are refused**

- **Changes to Google Calendar (or Outlook Calendar) are turned off for LegalWork**: choose **Allow changes** in the form, or turn on write access for the connector in **Settings > Integrations**.
- **This account hasn't granted LegalWork permission to change events**: reconnect the account in **Add > Plugins** with a connection that includes calendar write access.
- **This LegalWork server is read-only**: events can't be changed through this server.

## Add a deadline

1. Open the intended project's Calendar and choose **Create**. In the combined calendar, choose the project in the **Calendar** chip.
2. Enter a clear title, the confirmed due date and useful context. Set the assignee and reminders where needed. Check the time zone and any existing time-of-day information.
3. Attach the source document by selecting a project file, uploading it or dropping it into the dialog. Link a relevant project chat if useful.
4. Choose **Link records** to select the related Back Office records: matters, clients, people and organisations, and any type your firm added a link field for under **Back Office > Data model** (on Deadlines). Search, or narrow the list to one type.
5. Choose **Create**, then open the entry again to check the date, project, attachments and reminder settings.

To update links, open the deadline, choose **Link records**, and select or deselect records. **Save** applies the changes. **Cancel** discards the link edits. The links also show as the deadline's columns in **Back Office > More > Deadlines**; choose **Deadlines** in Calendar to open that table.

The manual date entry is available without a calculation skill. **Entered manually** describes how a date was recorded; it is not a legal verification. Editing an imported or recurring entry preserves advanced properties that the simple dialog does not expose. Do not assume a date edit has rewritten an entire recurring series.

## Ask the assistant to calculate a deadline

Provide the jurisdiction/procedure, the triggering event and its date, the relevant source and any court or filing-time details. Ask the assistant to use an installed deadline skill, record its calculation and attach the source. For example: "Use the supported deadline skill to calculate this deadline from the attached service record. Ask for any missing facts and show the calculation before I review it."

The supported German civil, England and Wales civil, and US federal civil skills cover specific scenarios. They can refuse missing facts or unsupported rules. The calendar must not replace a refused calculation with a guessed date. A saved calculation retains its inputs, rule version, source links and reasoning trace.

Calculated and imported dates can show **Needs review**. Inspect the source and calculation, then use the explicit review confirmation when satisfied. Changing the date or source clears that confirmation. Overriding a calculated date requires a reason and retains the original calculation in history. Completing a linked task does not complete the legal deadline; update the deadline's own status deliberately.

## Reminders, history and conflicts

Reminders notify you; they do not file a document or execute a workflow. Local reminders can work offline while the runtime is running. Shared reminder delivery depends on the firm's service; desktop notifications arrive while the desktop is running or after it reconnects. This calendar does not promise reminder emails or mobile push notifications. Check OS notification permissions as well as the entry's reminders.

Open the entry's history to inspect revisions. If you and a colleague change the same entry before it syncs, the calendar shows your version and reports the conflict: choose **Keep your version** or **Use shared version**. Until you choose, the entry cannot be changed. If your firm's sync is unavailable, the firm's entries stay in your calendar and can be edited; they go back to the firm when sync works again. Deleted entries have restore controls. Removing an attachment from an entry removes its link, not the source project file.

## Share or subscribe

Project **Share** controls who can access its calendar. Dated task entries also depend on sharing the project's tasks. Documents attached to calendar entries can be shared with the calendar even when general document sharing is off, so review those attachments before sharing.

With a supported active subscription, **Subscribe** creates a read-only calendar URL. A project calendar has its own link; the combined calendar has a separate combined link. Copy it into the calendar application's URL-subscription feature. That app chooses when to refresh, so changes may not appear immediately. Treat the link as an access credential and use **Disable link** in the subscription dialog to revoke it.

Private local entries included in a subscription are copied to the service and refreshed while LegalWork runs. The latest synced copy remains available when the computer is closed. The subscription is one-way viewing, not two-way editing, meeting-invitation delivery or a CalDAV account. ICS import/export exists in the backend but is not a Calendar UI button in the inspected implementation.

Related: [Tasks](tasks-intake.md), [Projects and sharing](projects-sharing.md), [Screen map](screens.md).

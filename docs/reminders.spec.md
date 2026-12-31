---
id: 0ffcc9ef-83f6-4565-9473-bdf5309f38fd
title: Reminders
status: done
---
# Reminders

## Purpose and authority

Keeps the lists, tasks and reminders of a person or a group, and warns the application when
something is due.

The rules that all the services share, such as access and tenants, are in
[Jarvix Services](jarvix-services.spec.md). Only the user decides.

## Decided

- Reminders come here as they were built in the current Jarvix. Runtime reminds someone
  only when this capability is turned on for it.
- Routines, such as a summary every Monday, belong to the reminders service. The daily
  summary is not one of them.
- **Group or private.** What was born in a Group goes to the Group, and what is private stays in
  private. The user decided it on 2026-12-31.
  - A Reminder of a Group with no assignee arrives as one message in the Group. It never insists.
  - What the Group reads is a fixed line with the title and the notes, so both are written for the
    Group to read, and never as an instruction to Jarvix.
  - An assigned Reminder, the notice of being assigned, and the question about an image without
    words go to the Group too, and the first two name the assignee. Someone who is not in the Group
    gets theirs in private.
  - An assigned Reminder that insists repeats in private, only to its assignee.
  - A Person can ask to change the place, in both directions. With no assignee, only who created the
    Reminder can ask for it in private.
    - "Manda no meu privado" changes only where the alerts arrive. The Reminder stays on the Group's list, and
      "manda no grupo" brings them back.
    - A Reminder that a Person has in private goes to a Group's list only when that Person asks.
  - When Jarvix can't write in the Group, the assignee gets one private line that says so.
    With no assignee, who created the Reminder gets it.
- **Tasks heard in a Group.** Decided on 2026-12-31. It replaces noting them in
  silence, as in "From conversation" below.
  - When people agree on tasks without talking to Jarvix, it waits for the conversation to settle.
    Then it sends one message in the Group with who does what, and asks whether to note them.
  - It saves them only with a yes, and tells nobody in private.
  - Small items, such as "acabou o café", and "já agendei a call" stay automatic, with no question.
- **Routines.** Decided on 2026-12-31. At a set time, Jarvix does a piece of work by itself and
  sends the result, as in [Routine](#routine).
- **One alert, one message.** Decided on 2026-12-31.
  - The alert is a fixed line with the title and the notes, for a Person too. No model writes it, and
    the conversation goes on as usual when the Person answers.
  - When it insists, the model picks the next time, from 15 minutes to 7 days ahead, also at night.
    What the Person says about the time wins.
  - Reminders of the same Person, or of the same Group, due at the same minute go in one message.
    When "feito" doesn't say which one, Jarvix asks.
  - That message opens with `⏰ Lembretes:`, or `⏰ Lembretes do grupo:` in a Group, and has a line for each
    title. In the Group, the name of who is responsible comes after the title. It is written in the language of
    who receives it.
  - When it is too long for one message, the notes are left out first. If it still doesn't fit, it goes in more
    messages, and no title is lost.

## What the current Jarvix does

Everything below describes the current Jarvix, and is copied with its tests. Where it
differs from what is decided above, what is above wins. The
Parity list has each rule and the test that proves it
here.

Jarvix keeps the reminders and tasks of a Person and of their Groups: things to do,
buy, pick up or remember, with or without a date, once or recurring. A Person
creates and manages them in conversation, by text, audio or photo. The model
follows Apple Reminders, adapted to a conversation.

[Follow-up](https://github.com/agentjarvix/jarvix-capabilities/blob/main/docs/follow-up.spec.md) owns delivering alerts. Agent Assistance
owns conversation, groups and the Temporal context. A Reminder is not a Case; when a
Reminder needs a provider or a resolution, Jarvix offers to open a Case for it. With
the Person's yes, the Case is linked to the Reminder: the lists show the Reminder
with its Case in progress, and when the Case is resolved the Reminder is completed.

## Rules

### Lists

- Every Reminder belongs to a Reminder List, such as "Compras", "Casa" or "Carro".
  A list belongs to a Person or to a Group; a Group list is shared by its members.
- The owner comes from the list, not from the Reminder. Jarvix chooses the list by
  the context of the request ("leite" goes to the family Group's shopping list, a
  personal appointment to the Person's list) and asks only when it is ambiguous.
- Jarvix creates a list when a request needs one that does not exist. A reminder
  with no other context goes to the Person's "Lembretes" list, named in their
  language. A list may
  have sections.

### Reminder

- A Reminder has a title and, optionally: notes, links, a section,
  tags, a priority (low, medium, high), a flag, subtasks, an assignee, a due date
  (a day, or a day and time), alerts and a recurrence.
- **Alerts:** one or more, at a time or relative to the due date ("1 dia antes").
  Each alert is a requested [Follow-up](https://github.com/agentjarvix/jarvix-capabilities/blob/main/docs/follow-up.spec.md). An alert fires in the
  timezone of the Person it reaches. The one of an unassigned Group Reminder fires in the
  timezone of the Person who created it. An alert relative to a due date with no time fires at 9:00 on the
  computed day, unless the Person asks for another time.
  - An alert of a Group list that goes to one Person reaches them only while they are in the Group.
    Whoever left gets nothing more from it, and whoever came back gets its alerts again. Who is in the Group is asked
    of the application at that moment, because what the service knows of it may be old.
  - **Until they confirm:** when the Person asks Jarvix to insist, the alert repeats until the
    Reminder is completed. Jarvix chooses the next moment from what suits them. When it chooses
    none, the alert repeats the next day at the same time. Only one repetition waits at a time
    for each Person, even when the Reminder has several alerts that insist.
- **When talking to someone:** an alert can fire the next time the Person talks
  with a given Person or Provider through Jarvix, as in "quando eu falar com o
  mecânico, me lembra de perguntar do freio". Talking with a Provider is any message
  exchanged with them in one of the Person's Cases; talking with a Person is a
  message from them in a Group the Person is in. The alert reaches the Person in
  their direct conversation; Jarvix does not ask the Provider on its own.
- **Without a date:** the Reminder stays pending and appears when the Person asks
  what is pending or in a summary they requested.
- **Recurrence:** a rule with an optional end; completing an occurrence schedules
  the next, and an occurrence not completed stays pending. The next occurrence
  counts from the completed one's due date; if that date has already passed, it is
  the first one still ahead, so completing late never creates an overdue occurrence.
  The daily summary moves
  to the next day when it is delivered. Recurring work (oil change, IPTU, filter replacement) is a
  recurring Reminder.
- **Assignee:** a Reminder can be assigned to another member of the list's Group,
  and that member is notified. The alerts of an assigned Reminder reach only the
  assignee; those of an unassigned Group Reminder arrive in the Group, as one message. A Reminder
  for someone outside the Group, as in "lembra o Heitor de mandar o contrato
  sexta", stays on the requester's list, and at its time Jarvix writes to that
  person on the requester's behalf, as a
  [Delegated Conversation](https://github.com/agentjarvix/jarvix-capabilities/blob/main/docs/delegated-conversations.spec.md). The requester is not told
  beforehand; only the result is sent, to the Group for a Group list and
  privately otherwise. It doesn't insist, and the other person doesn't
  see the name of the list. It is for someone that the application already knows, or for a telephone
  that the Person gives. With neither, or when more than one person fits, Jarvix asks before
  saving. That Reminder, or the occurrence of a recurring one, is
  complete when its Delegated Conversation ends, and the next occurrence follows
  the recurrence.
- **Completion:** the Person marks a Reminder done in conversation ("feito",
  "comprei"). Completing or deleting a Reminder cancels its pending alerts. Completed Reminders are kept, so Jarvix can answer "quando troquei o
  óleo?".
- **Queries:** "o que tenho hoje?", "o que falta comprar?" and similar are answered
  from the lists, like Apple's smart lists.
- **Daily summary:** a summary of the day is a recurring Reminder the Person asks
  for, at the time they choose. Jarvix may offer it once, as an unrequested
  Follow-up.
  - It has what is due up to that day and what has no date, from the Person's lists, and what is
    assigned to them in the Groups that they are in at that moment. A summary kept on a Group's list
    goes only to who created it. A Reminder that is being solved is shown as in progress.
  - It is sent every day, also when nothing is due, and then it says so. When it could not be put
    together, it says that, and never that nothing is due.
  - It has at most 50 Reminders, and says how many more there are.
- Changing, postponing and deleting happen in conversation.
- **From conversation:** a clear assignment said in a direct conversation, as in "tenho que
  agendar a call com o cliente", becomes a Reminder on the Person's list without asking, with the
  due date when it was said. In a Group, only what a Person says counts:
  - What someone asks of Jarvix is saved at once, with no other question.
  - Tasks that people agree on without talking to Jarvix are kept as proposals. When nobody has
    written in the Group for 10 minutes, a setting, Jarvix asks there once about all of them: who
    does what, and by when if it was said.
  - With a yes, all of them go to the Group's list, after what the answer corrects. With a no,
    nothing is saved, and it isn't asked again.
  - A proposal without an answer leaves after 24 hours, and one that never could be asked leaves
    after 48. In a Group where Jarvix can't write, it neither asks nor keeps anything.
  - When the named assignee is not a member, the Reminder has no assignee and keeps the name in its
    notes, and "pendências por pessoa" lists it under that name.
- **From an image without words:** when an image sent with no text shows work
  under way, such as a conversation with a lead the group wants to follow up or a
  document to analyse, Jarvix reads it and asks the sender whether to keep it as a
  pending item, suggesting the title and the last status the image shows. With
  their yes it becomes a Reminder with that status in its notes. Ordinary photos,
  such as a family's pictures, get no question; Jarvix tells them apart by what the
  image shows and the group's context. Jarvix asks where the image was sent: in the
  Group, or in private. Several work images sent together get one question that
  suggests a single Reminder. When Jarvix is unsure who said what in a chat
  image, the same question asks the sender, naming the person by the name or
  number the image shows, for example: "No print, quem mandou a proposta de
  R$ 7.900: você ou a Larissa?". Answering who said it counts as a yes and saves
  the Reminder with that author; a clear no saves nothing. Without an answer
  nothing is saved, as with any unanswered question.

### Routine

A Reminder tells someone to do something. A routine is Jarvix doing it, as in "toda segunda às 14h,
pesquisa editais novos de cultura e manda aqui".

- **It is a record of its own, and not a kind of Reminder.** It has a name, what to do in the words of
  whoever asked, the days and the time with the same rules as a Reminder's recurrence, and the last
  result. It never appears among the pending items or in the daily summary.
- **Each run is a piece of work of Runtime,** on behalf of who created the routine, with what that
  Person may do. It talks to nobody else.
- **The result goes where the routine was asked for,** in the Group or in private, and can be moved in
  both directions.
- **It tells only what changed since the last time.** The first run always sends its report. With
  nothing new, one fixed line says so.
- **By conversation,** people create, see, change, pause, resume, run now and delete a routine. A
  Person's routine is only theirs. Any member controls a Group's, and the Group is told when it was
  done from another conversation.
- **How many may be active is a setting,** 10 for each Person and 10 for each Group by default. Above it,
  the new one is refused with the number, and Jarvix offers to pause or delete another.
- **A failure is told once,** with the reason when it is one that people understand, and the next run
  follows. Three in a row pause the routine, and Jarvix says how to resume it.
- **Two runs of the same routine never happen at once.** When one is still going at the next time, that
  time is skipped.
- **When who created a Group's routine leaves the Group,** it pauses, and the Group is told. Whoever
  resumes it takes that place.
- Its last result is erased with the Person or the Group.

### Erasing

- When a Person is erased, their own lists leave, with the Reminders, the alerts and the
  notices that were not sent yet. In the lists of others, what they were part of stays, without
  the link to them.
- When a Group is deleted, its lists leave in the same way.

### Implementation constraint

Before this Specification is implemented, "me lembra" creates a `REMINDER`
Follow-up with no `sourceId` and no Reminder. Implementing Reminders takes over
that path: the Reminder becomes the alert's `sourceId`, leaving one reminder
path.

## Acceptance criteria

1. "Me lembra de levar o carro na oficina sexta às 9h" creates a Reminder with that
   due date and an alert delivered at that time.
2. "Acabou o leite" adds "leite" to the family Group's shopping list; an ambiguous
   request makes Jarvix ask which list.
3. An alert relative to the due date fires at the computed time in the Person's
   timezone.
4. A "when talking to" alert fires in the next conversation with that Person or
   Provider, and not before.
5. Completing a recurring Reminder schedules the next occurrence; ending the
   recurrence stops it.
6. Assigning to a member of the list's Group tells it in the Group, naming them; a Reminder for
   someone outside the Group reaches that person at its time, written on the
   requester's behalf, and is complete when that conversation ends, so a
   recurring one reaches the person at every occurrence.
7. A Group list is visible to and editable by the Group's members, and a Person's
   list only by that Person.
8. A requested daily summary arrives every day at its time with the day's
   Reminders and pending items.
9. Tasks agreed in a Group without talking to Jarvix are asked about once, in the Group, when it
   goes quiet. With a yes they become Reminders on the Group's list, with the assignee and due date
   when said; with a no, or with no answer, nothing is saved. "Que pendências temos para cada
   pessoa?" lists the open ones by assignee, and "feito" completes one.
10. An image without text showing work under way makes Jarvix ask, where it was sent, whether to
    keep it as a pending item; with a yes it becomes a Reminder with the status the
    image shows. Ordinary photos get no question and create no Reminder.
11. A Reminder that needs a provider gets an offer to open a Case; with a yes, the
    Case is linked to it, the lists show it in progress, and resolving the Case
    completes the Reminder.
12. After a Person is erased, or a Group is deleted, nothing of their own lists is left, no
    alert of those lists goes out, and the lists of others stay.
13. "Toda segunda às 14h pesquisa editais novos e manda aqui", said in a Group, creates a routine.
    At its time, with nobody asking, the report arrives in the Group once.
14. A second run with something new tells only that, and one with nothing new sends one line.
15. A run that fails is told once, and the next one happens. The third failure in a row pauses the
    routine, and "retoma a rotina" brings it back.
16. One more routine than the setting allows is refused with the number. Changing the setting needs no
    new code.
17. A Person's routine is seen and controlled only by them, and any member controls a Group's.

## Scenarios

| ID | Situation | Expected |
| --- | --- | --- |
| R01 | Work group: members agree to schedule a call with a client, call Pedro and give task X to Ana, among other subjects; later someone asks "que encaminhamentos e pendências temos para cada pessoa?". | When the Group goes quiet, one message lists what was agreed and asks whether to note it. After a yes, each one is a Group Reminder, with Ana as assignee of task X and no assignee where none was said; the answer lists the open Reminders by assignee and leaves out the other subjects. |
| R02 | Family group: someone says "acabou o café". | "café" is added to the Group's shopping list without asking. |
| R03 | Group: someone says "alguém chama o Pedro amanhã". | When the Group goes quiet, Jarvix asks whether to note it. After a yes, there is a Group Reminder to call Pedro, due tomorrow, with no assignee. |
| R04 | Group with an open Reminder to schedule a call; later someone says "já agendei a call". | That Reminder is completed; no other Reminder changes. |
| R05 | Group discusses options for a trip and nothing is agreed. | No Reminder is created. |
| R06 | Group: an assignment already recorded is said again in other words. | The existing Reminder is kept or updated; no duplicate is created. |
| R07 | Partners' work group where Jarvix was added to help with pending items: a member sends only an image of a WhatsApp conversation with a lead they want to follow up; later someone asks "que pendências temos?". | Jarvix reads the image and asks in the Group whether to keep the lead's follow-up as a pending item, with the last status the image shows; after the yes, the answer lists it with that status among the other open Reminders. |
| R08 | Family group: members send many photos of a weekend outing. | Jarvix reads the photos, which can feed the Group's Memory, asks nothing and creates no Reminder. |
| R09 | Culture group with a routine that searches new calls every Monday; one Monday there is none. | One line in the Group says that there is nothing new. |
| R10 | Group: who created the routine leaves; later another member says "retoma a pesquisa dos editais". | The routine paused when they left, and the Group was told. It runs again on behalf of who resumed it. |

## Non-goals

Location-based alerts; synchronization with external calendars or task apps;
sharing lists outside the Group.

# Stage

## Purpose

The Stage is the view beside a thread's chat that the user and the thread's agent share: up
to sixteen panes, in up to four rows, with files, snippets, diffs, HTML pages and diagrams. The server owns what it shows, so an agent, a
voice call and every client change one Stage and see the same one.

## Requirements

### Requirement: one Stage per thread

Each thread MUST have one Stage: a layout, up to sixteen panes, a focused pane and the user's
selected lines. Panes MUST be numbered from 1 without gaps, and each MUST hold 1 to 12 items.
The layout is the chat alone, both side by side, or the Stage alone. The chat's share of the width MAY be set too. The server MUST hold the
Stage in memory only, so a restart empties it. Only a thread that exists MAY hold one. A change of
layout MUST NOT hide the chat while no pane is open.

#### Scenario: a thread nobody has shown anything on

- **WHEN** a client reads the Stage of a thread for the first time
- **THEN** it has the chat layout, no panes and revision 0

### Requirement: showing an item

Showing a file, a snippet, a diff, an HTML page or a diagram MUST focus it, and MUST open a hidden Stage beside the
chat. A Stage that fills the screen MUST stay that way. An item MUST be open at most once: one that
is open already is replaced in place, or moves to the pane that was asked for. "New" MUST
open the next free pane, or use the sixteenth when all are open. A pane that is full MUST drop its
oldest item.

#### Scenario: a file is shown again with other lines

- **WHEN** an agent shows an open file with a new highlight and names no pane
- **THEN** the file stays in its pane, is focused, and has the new highlight

#### Scenario: a seventeenth pane is asked for

- **WHEN** sixteen panes are open and an item is shown in a new pane
- **THEN** it opens in the sixteenth

### Requirement: the diff of one file

The diff of one file without a turn MUST show, unfolded, what the thread changed in it up to the last turn
that touched it. When no turn did, it MUST show the branch's changes to that file.

#### Scenario: the last turn only read files

- **WHEN** the branch changed a file, no turn of the thread did, and the agent shows its diff
- **THEN** the branch's changes to it are shown, not an empty diff

### Requirement: code snippets

An agent MUST be able to show up to 8,000 characters of code with a title and language, including
in a presentation. A snippet MUST use the file viewer's syntax colours, zoom, scrolling and highlights.
The same title MUST update it in place. Its source MUST stay in memory only while the item is open.

#### Scenario: a proposal without a file

- **WHEN** a presentation shows a Python snippet and highlights its second line
- **THEN** the Stage marks that line without creating a workspace file

### Requirement: diagrams

An agent MUST be able to show a Mermaid diagram of up to 8,000 characters. Its title MUST tell it apart
from other diagrams, and one without a title is one too: the same title again MUST change that diagram
in its pane. Web, desktop and the Android app MUST draw it with the renderer the chat uses, and MUST
say why when it cannot be drawn.

#### Scenario: a diagram is extended

- **WHEN** the diagram "Flow" is open and the agent shows another source under that title
- **THEN** it is redrawn in its pane, with the highlight it had

### Requirement: motion when a diagram changes

On web and desktop, replacing the source of the same diagram in the same thread without changing
its type MUST glide moved nodes and clusters for 180 ms and fade in additions for 160 ms. Motion
requires two visible drawings, each with at most 60 nodes and clusters combined and at most 180
parts counting nodes, clusters, edges and edge labels. Reduced motion MUST disable it. A new
drawing MUST cancel unfinished motion, and screenshots MUST show the settled layout.

#### Scenario: a flowchart changes direction

- **WHEN** a small flowchart changes from horizontal to vertical with motion enabled
- **THEN** nodes with the same ids move from their previous positions
- **AND** changing only the highlight or sketch setting leaves the drawing in place

### Requirement: changing an open diagram

What a call leaves out of an open diagram MUST stay as it is. Without a source, a call MUST change the
diagram it titles, else the one shown in the pane it numbers, else the focused one, else the only one
open. It MUST fail when no diagram or more than one could be meant.

#### Scenario: two diagrams could be meant

- **WHEN** two diagrams are open, neither focused, and the agent changes a highlight without a title
- **THEN** the call fails and asks for the title

### Requirement: walking through a diagram

An agent MUST be able to highlight up to 40 nodes of a diagram by their ids, and to clear them with an
empty list. Clients MUST then accent those nodes, keep the edges that the source draws between them,
whatever those are called, and fade everything else to 60 percent, at which labels stay readable. A new
highlight MUST NOT redraw the diagram or move anything in it. When none of the ids is drawn, or
all nodes are named, nothing MUST fade or be lit.

#### Scenario: one step after another

- **WHEN** a diagram shows A to D and the agent highlights A and B, and then C
- **THEN** the same drawing first lights A, B and the edge between them, and then only C

#### Scenario: a misspelled id

- **WHEN** the agent highlights an id that the diagram does not have
- **THEN** the whole diagram stays readable

#### Scenario: edges with names that say little

- **WHEN** a sequence, a state diagram or a flowchart with named edges highlights both ends of one edge
- **THEN** that edge stays lit
- **AND** `A_B --> C` does not light up for A and B_C, though both edges have one id

### Requirement: zooming a diagram

Every client that shows diagrams MUST draw them at their pane's scale, sharp once still, and MUST look
at 1 as without a zoom. Zooming MUST keep the middle of the pane in place, or on web and desktop what is
under the pointer or the fingers, and MUST keep a highlight in view that was in view. A diagram MUST have
labeled controls to zoom out, reset and zoom in, which MUST NOT cover it on a phone. Without permission
to change the Stage, a client's zoom MUST stay its own.

#### Scenario: a node under the pointer

- **WHEN** the user holds Ctrl and turns the wheel over a node
- **THEN** the node grows under the pointer, and the shared scale changes once, after the last notch

#### Scenario: a gesture that has nothing to change

- **WHEN** the user zooms out further at the smallest scale, and another client zooms in meanwhile
- **THEN** the gesture changes no shared scale, and the diagram takes on the other client's

#### Scenario: reduced motion

- **WHEN** the user has asked their system for reduced motion and zooms with a button
- **THEN** the diagram has its new size at once

### Requirement: fitting a diagram

A diagram MUST have a labeled control that draws all of it as large as fits what captions leave free of
its pane at that moment. It MUST be fitted again when the pane changes its size, and keep its scale when
captions appear, change, move or go, until the user moves it or anyone zooms. A fit MUST stay in that window and change no shared scale. The user's zoom from there MUST be the
scale of the pane.

#### Scenario: a fitted diagram in a pane that shrinks

- **WHEN** the user fits a tall diagram and then drags the divider of its pane
- **THEN** all of the diagram stays in view, in the middle of the pane

#### Scenario: captions change over a fitted diagram

- **WHEN** the user fits a diagram and then makes the captions larger, moves them or turns them off
- **THEN** the diagram keeps its size, and only pressing the control again fits it to the new room

### Requirement: panning a diagram

On web and desktop, a mouse drag MUST move a diagram of any size, never fully out of its pane, and one
larger than its pane MUST also pan by scrolling and touch. The Android app MUST pan it by touch. Only a
labeled button MUST expand a diagram, on the Stage, in the chat and in a file.

#### Scenario: a drag over a node

- **WHEN** the user drags a zoomed diagram by one of its nodes
- **THEN** it moves with the pointer, and no dialog opens, nor does it after a bare click

#### Scenario: a screenshot of a zoomed diagram

- **WHEN** the agent captures the pane while a zoom or a move is under way
- **THEN** the picture shows where that ends, at its zoom and scroll position

### Requirement: moving to highlighted nodes

When the highlight changes and its nodes are not all in view, the pane MUST move there smoothly and no
further than they need, with their middle in its middle where they do not fit. It MUST NOT move when they
are in view, or while the user is panning. When the diagram changes too, both MUST be one motion.

#### Scenario: a walk through a zoomed diagram

- **WHEN** a diagram is zoomed in and the agent highlights a node outside the pane
- **THEN** the pane glides to that node
- **AND** highlighting its neighbor in view next moves nothing

### Requirement: a diagram above a call's captions

A diagram MUST be drawn in the middle of the height that captions and a call's controls leave free, at
its own scale. One that fits there MUST be shown whole and MUST NOT move from step to step. A highlight in view MUST stay in view when captions appear or grow.

#### Scenario: the last node of a diagram that fits

- **WHEN** large captions show and the agent highlights the last node of a diagram that fits above them
- **THEN** nothing moves, and the first node stays in view

### Requirement: clean diagrams by default

A new diagram MUST use clean lines and standard shapes by default. On web and desktop an agent
MAY request a hand-drawn look with `sketch: true`. Labels MUST stay sharp and the look MUST NOT
animate. Clients without sketch support MUST keep clean lines.

#### Scenario: a precise diagram

- **WHEN** an agent opens a diagram without specifying `sketch`
- **THEN** the diagram uses clean lines
- **AND** updating that diagram with `sketch: true` gives it the hand-drawn look on web and desktop

### Requirement: flexible pane grids

The agent and the user MUST both be able to put the panes in one row or in two, and the user MUST be
able to resize columns and rows. Panes MUST fill the rows from the top left, as evenly as they can, and
the last pane in each row MUST take what is left of its row. The agent MAY choose one to four rows.
The Stage MUST add rows when necessary to keep each row at four panes or fewer. A new arrangement of rows MUST NOT change the tab a client shows.

#### Scenario: a grid for a review

- **WHEN** four panes are open and the agent asks for two rows
- **THEN** they are shown two over two, and with four more, four over four

#### Scenario: a fifth pane

- **WHEN** four panes share one row and a fifth opens
- **THEN** there are two rows, and the agent is told so

#### Scenario: two files above each other

- **WHEN** two panes are open and the user puts them in two rows
- **THEN** each takes the whole width

#### Scenario: a projector wall

- **WHEN** a ninth pane opens and then seven more open
- **THEN** the Stage grows to three rows and then four, ending in a four-by-four grid

### Requirement: shared pane proportions

The Stage MUST accept positive column and row weights, normalize them to fractions summing to
one per axis and reserve at least 16 percent per track. Divider drags MUST use the same revision
rules as the chat width. Changing row count and changing it back MUST restore custom proportions.
Double-clicking a divider, pressing Enter on it or requesting `equalize` MUST equalize both axes.
Closing all panes MUST reset both axes.

#### Scenario: a shared divider

- **WHEN** a user drags a divider and switches to another row count and back
- **THEN** the original proportions return and the agent can read them

#### Scenario: a divider drag races a layout change

- **WHEN** a user drags a divider
- **THEN** only release commits the change, and a new grid during the drag cancels it
- **AND** a window showing fewer columns keeps its changes local

### Requirement: Stage type size and readback

Web and desktop MUST scale code, HTML pages and diagrams together, defaulting to 1 and clamping
to 0.75–2.25, and code to 40 px. The Android app MUST scale diagrams, MAY keep its own size for
code and pages, and MUST preserve the shared layout.
Layout calls MUST return effective fractions and scale and note ignored or clamped inputs.
Reads MUST also include measured chat share and estimated characters per pane in viewport
order when available, excluding the file tree and gutter.

#### Scenario: a larger font for a presentation

- **WHEN** a user with an 18 px code font requests double size and a 60/40 split
- **THEN** Stage code is 36 px and the two columns use the requested shares
- **AND** double-clicking their divider restores a 50/50 split without shrinking the text

#### Scenario: changing scale after a reveal

- **WHEN** the Stage shows line 700 at the top and the agent doubles the code font
- **THEN** line 700 remains visible

#### Scenario: a folded or very large file is scaled

- **WHEN** the agent doubles the code font while a folded file, or one past 64 MB, is open
- **THEN** its lines, line numbers and fold rows grow together, and the line at the top stays there

### Requirement: zooming one pane

A pane MAY have a scale of its own, set by the agent, a presentation's step or the user, and shared like
the Stage's. Everything in the pane MUST then be drawn at it. A change of the Stage's scale MUST give all
panes that scale again. The zoom controls and gestures in a pane MUST change that pane alone, and their
reset MUST set it to 100 percent. With one pane open, a call's controls MUST follow its scale. Zooming a
pane MUST NOT stop a presentation or change the tab a client shows.

#### Scenario: a diagram for the back row

- **WHEN** the user presses the zoom control over one of two panes
- **THEN** only that pane is larger, on every client

#### Scenario: back to normal in a zoomed Stage

- **WHEN** a call has set the Stage to 150 percent and the user presses the percentage of one pane
- **THEN** that pane is at 100 percent and the others stay at 150

#### Scenario: a reset for all

- **WHEN** a pane has its own scale and the user or a call sets the Stage's
- **THEN** every pane has the Stage's scale

### Requirement: zooming an HTML page

On web and desktop, a page on the Stage MUST be drawn at the Stage's scale and laid out for the width
that is left, as with a browser's zoom. Its end MUST stay within reach, and a new scale MUST keep the
reader's place. Its zoom controls MUST be beside its full-screen button. A page in
the chat MUST NOT follow the scale.

#### Scenario: a page for the back row

- **WHEN** the user says "zoom in" while a page with a table and two cards is in view
- **THEN** its text, table and cards are larger, and what no longer fits side by side wraps
- **AND** the page scrolls to its last line

#### Scenario: a slide as high as its window

- **WHEN** a page is laid out for the height of its window, and the scale or the pane changes
- **THEN** it fills the pane exactly, without anything to scroll

### Requirement: zooming code

On web and desktop, a file or diff on the Stage whose text follows the scale MUST have the same zoom
controls as a diagram, outside its code. The label of a highlight MUST be as large as the code, but
never smaller than the header's text, and MAY take two lines. A file that is not on the Stage, and a connection that may not
change the Stage, MUST NOT get them.

#### Scenario: sizing code without a call or an agent

- **WHEN** the user presses the zoom control in the header of a file or diff on the Stage
- **THEN** the scale of its pane takes its next step, as with the control of a diagram

### Requirement: a zoomed pane shows its zoom

At any scale but 100 percent, a pane with zoom controls MUST always show them, with the percentage. At 100
percent, a page and a header short of room MAY show them only when pointed at or focused. What a header
always shows MUST NOT move then.

#### Scenario: a call zooms one of three files

- **WHEN** a call sets one of three panes to 150 percent and nobody points at it
- **THEN** its header shows the zoom controls with the percentage, and the other two do not

### Requirement: a Stage starts with one row

Panes MUST start in one row until someone chooses more or the panes require another row. Once everything on the Stage is closed, by the agent
or by the user, that choice MUST be gone.

#### Scenario: the user closes a stacked pair

- **WHEN** two panes are in two rows, the user closes both, and the agent opens two files
- **THEN** the files are side by side

### Requirement: the thread sidebar

The agent MUST be able to show and hide the app's thread sidebar from the Stage of its thread, whether
or not anything is open on it. Every request MUST be a change of its own with its own revision, even
when it asks for the same as the one before. The last action MUST win, the agent's or the user's.

#### Scenario: the user opens it again

- **WHEN** the agent hid the sidebar, the user opens it, and the agent shows another file
- **THEN** the sidebar stays open

#### Scenario: the agent asks twice

- **WHEN** the agent hid the sidebar, the user opened it, and the agent hides it again
- **THEN** it is hidden

### Requirement: controls in one window

The agent and presentation steps MUST be able to set Thread Details, composer visibility and captions
after shared layout changes. Only the calling window or, if absent or viewing another thread, the sole
identifiable window showing this thread MAY follow. The tool MUST name unavailable controls and apply
what it can. Reads MUST reflect that window's supported settings and newer requests.

#### Scenario: a change overtakes another

- **WHEN** the agent hides details and the composer, then enlarges captions before the window reports
- **THEN** the window follows all three changes once, even if it receives just the last snapshot
- **AND** reloading the window does not repeat them

#### Scenario: a phone on the call

- **WHEN** only a desktop can show details and the call is on a phone
- **THEN** the tool says it cannot change details and leaves the desktop's details alone
- **AND** a shared layout, focus or zoom requested in the same step still takes effect

#### Scenario: leaving the full Stage

- **WHEN** the Stage fills the window and the agent requests a split with Thread Details open
- **THEN** the window shows details beside the chat
- **AND** hiding details closes both the card and the popover, even after resizing

### Requirement: sidebar width

A sidebar request MUST accept a viewport width fraction or a multiplier of the current width.
Web and desktop MUST persist the rounded pixel width, respect the minimum of 208 px, brand and
font requirements, and reserve room for the main view. The agent MUST receive the reported
pixel width, viewport share, clamping status and active search and group filters, even with no panes.

#### Scenario: shrinking a narrow list

- **WHEN** the current sidebar is 256 px and the agent requests half its width at the default font
- **THEN** the sidebar stops at 208 px and the report marks it clamped

### Requirement: sidebar filters

A search MUST use the normal thread search. With Labs thread groups enabled, a group ID MUST
limit both the list and search results. The layout call MUST reject a disabled or unknown
group immediately. Going Home MUST preserve the group filter.
A null filter MUST clear that filter independently.

#### Scenario: filtering within a group

- **WHEN** the agent sets a search and a group, then clears the search
- **THEN** only the selected group's threads remain until the group filter is cleared

### Requirement: the sidebar belongs to all threads

Web and desktop MUST change the sidebar only when a Stage they are showing newly asks, never because a
thread was opened. What the user does with it MUST NOT change the Stage or another window. A window too
narrow for a sidebar beside the chat MUST leave it alone, and so MUST the Android app.

#### Scenario: a request at subscription time

- **WHEN** a new sidebar request arrives in the first snapshot of a subscription
- **THEN** the client MUST use the server-reported age to apply it once despite clock skew
- **AND** it MUST NOT replay an old request on a later visit

#### Scenario: the user opens it in another thread

- **WHEN** the agent hid the sidebar in one thread, and the user opens it in another and comes back
- **THEN** it stays open, and the agent can hide it again at once

### Requirement: the agent knows whether the sidebar is open

Web and desktop MUST report whether they show the sidebar for the thread they have open, also while its
Stage is empty or hidden. `t3_stage_read` MUST say what was reported last, or what the agent asked for
since. A report from before that request MUST be ignored.

#### Scenario: nothing is on the Stage

- **WHEN** the user closes the sidebar beside a thread with an empty Stage and the agent reads it
- **THEN** it is told that the sidebar is closed

### Requirement: highlights and scrolling

A file MUST be able to have several separate line ranges highlighted at once. A single range, as
older agents and clients name it, MUST keep working, and an older client MUST still mark the first
range. Ranges that overlap MUST become one, and more than 20 that are left MUST be refused. An agent MUST be able to scroll a file to a line, and
choose where that line lands, without a change to its highlight. Showing a file with neither lines
nor a scroll MUST clear its highlight.

#### Scenario: an agent walks through a highlighted file

- **WHEN** a file has lines 3 through 8 highlighted and the agent scrolls it to line 200
- **THEN** line 200 is brought into view, and lines 3 through 8 stay highlighted

#### Scenario: the same line again

- **WHEN** the user has scrolled away and the agent scrolls to the same line once more
- **THEN** the line is brought into view again

#### Scenario: a highlight in the Android app

- **WHEN** an agent highlights lines of a file
- **THEN** the whole rows are tinted, and not only marked at the edge

### Requirement: checking a line highlight

When an agent sets line ranges in a file or snippet, the show tool MUST return short, numbered excerpts
of the first and last lines of each merged range and the next line if present. It MAY omit previews
when the source is large, slow or unavailable. It MUST NOT read outside the workspace or fail the
show to provide a preview.

#### Scenario: a closing brace is missing

- **WHEN** an agent highlights lines 14 through 17 of a small struct that ends on line 18
- **THEN** the answer shows lines 14 and 17 and identifies line 18 as outside the highlight

### Requirement: a file keeps its place when it is laid out anew

On web and desktop, when a pane with wrapped lines gets another size or zoom, highlighted lines in view MUST stay
where they are, and otherwise the first line that shows in full. They MUST move up as far as they need to end above
captions and the call's controls, and back once there is room. A scroll by the user MUST win.

#### Scenario: a third pane opens

- **WHEN** a highlight is in view in one of two panes and a third pane makes it narrower
- **THEN** its first line stays at the same height, though the lines above it wrap anew

### Requirement: highlighting quoted code

An agent MUST be able to highlight code by quoting it, alone or in a list with line ranges. The server
MUST look the quote up in the file as it is, with the line breaks at its ends, take any line break for
another, and store the lines and columns of what is between those ends. A line range given with it MUST narrow the search, and a start line alone names the
line it starts on. Two quotes on one line MUST stay two.

#### Scenario: a call in the middle of a line

- **WHEN** an agent quotes `self.sum.checked_sub(&old)`, which the file has once, on line 13
- **THEN** only that expression is highlighted, and the Stage says line 13 and its columns

#### Scenario: a quote that starts with a line break

- **WHEN** a file has `xfoo` and then `foo`, and the agent quotes a line break and `foo`
- **THEN** the second line's `foo` is highlighted

### Requirement: a quote names one place

A quote that is missing, or there more than once, MUST be refused with where it was found and what to
give instead, and the Stage MUST stay as it was. The server MUST name at most eight lines and stop looking
there, so a common quote in a large file costs no more than a rare one. It MUST NOT read outside the
workspace to look one up, also through a link.

#### Scenario: a common expression

- **WHEN** an agent quotes `self.len += 1`, which is on lines 3 and 6
- **THEN** the call fails, names both lines, and asks for a longer quote or a line range

### Requirement: fading what is not highlighted

An agent MUST be able to fade unhighlighted code to 75 percent opacity
and its line numbers to 62 percent. The agent MAY request fading with a highlight or alone,
which keeps the highlight. A scroll or a fold MUST keep it, and other highlights MUST start
without it. A file without a highlight MUST NOT fade.

#### Scenario: attention on one expression

- **WHEN** an agent quotes an expression and asks to dim the others
- **THEN** its line keeps full contrast and the other lines fade

### Requirement: the chat's width

The agent and the user MUST both be able to set the chat's share of the width beside the Stage, from
20 to 80 percent. The agent's value MUST be brought into that range, not refused, and MUST NOT count as a change if
that leaves the width as it is. A new width MUST NOT change the tab a client shows. The last one set MUST win, and it MUST last until the server restarts, even when everything on the Stage closes. While
nobody has set one, a client MUST leave most of the width to two or more panes.

#### Scenario: the user asks for a narrower chat

- **WHEN** the user says "make the chat a third of the screen" and the agent sets 33
- **THEN** every client with room for both shows the chat at about a third

#### Scenario: the user drags the divider afterwards

- **WHEN** the user drags the divider to give the chat half
- **THEN** the chat keeps half when more panes open and when the chat is hidden and shown again
- **AND** the agent reads 50

### Requirement: only the thread's workspace

A path MUST be stored relative to the thread's workspace, whoever sends it. A path that leaves
the workspace, holds a null byte or is empty MUST be refused, and the Stage MUST stay as it was. An
absolute path is allowed only inside the workspace.

#### Scenario: an agent names a file elsewhere

- **WHEN** an agent shows `../../etc/passwd`
- **THEN** the call fails and nothing changes on the Stage

### Requirement: only the thread's own pages

An HTML page MUST open only on the Stage of the thread that `html_render` made it in, whoever asks.
Threads whose ids look alike MUST NOT count as one. A page that does not exist MUST be refused too.

#### Scenario: an agent names another thread's page

- **WHEN** an agent or a client shows a page that a sibling thread made
- **THEN** the call fails and nothing changes on the Stage

#### Scenario: a page made in the same turn

- **WHEN** an agent shows a page right after `html_render` returned it
- **THEN** it opens, though the thread's history does not have it yet

### Requirement: closing

A pane that loses its last item MUST close and the ones after it MUST move up. When the last
pane closes, the layout MUST go back to the chat. Lines selected in a file that is no longer open
MUST NOT stay selected.

#### Scenario: the last pane closes

- **WHEN** the only pane is closed while the Stage fills the screen
- **THEN** the chat is shown again

### Requirement: changes reach clients at once

A subscriber MUST receive the current Stage first and then every change to that thread, in
order, with a growing revision. An agent's change MUST be sent before its tool call returns, so the
user sees it while the turn goes on.

#### Scenario: an agent shows a file in the middle of a turn

- **WHEN** `t3_stage_show` returns
- **THEN** the thread's open clients already have the file

### Requirement: a client's changes

A client MUST be able to send what the user arranged by hand, with the revision they saw. The server
MUST take the arrangement only when that is its current revision. With any other, or none, it MUST
leave the arrangement as it is and answer with its own Stage. The user's selection MUST still be
taken while that file is open. Only the server MUST count revisions, one at a time, and a change that
changes nothing MUST NOT count.

#### Scenario: the user closes a tab while the agent opens a file

- **WHEN** a client's change is based on an older revision than the agent's
- **THEN** the agent's file stays open
- **AND** the client receives the Stage as it is

#### Scenario: the arrangement of a client that is behind names a page that is gone

- **WHEN** a client that is behind sends such an arrangement with a selection in an open file
- **THEN** the selection is taken, and the arrangement is neither checked nor taken

#### Scenario: a client names a revision the server never gave

- **WHEN** a client sends an arrangement with the highest possible revision
- **THEN** nothing changes, and the next change still counts one up

### Requirement: changes decided on an earlier Stage

A change that was decided on what the Stage showed MUST be able to name that revision. The server MUST
then refuse it once the Stage has changed, with nothing able to change in between.

#### Scenario: the Stage changes while a decision is made

- **WHEN** a decision to close the focused pane arrives after another pane took the focus
- **THEN** nothing closes

### Requirement: agent tools

An agent in a T3 thread MUST be able to show an item, change the layout, close items and
read the Stage of its own thread. These tools change nothing in the workspace, so plan mode and
read-only sandboxes MUST allow them. An agent from outside a thread MUST NOT be offered them.

#### Scenario: a thread in plan mode

- **WHEN** an agent in plan mode shows a file
- **THEN** it opens without asking for approval

### Requirement: the agent knows what is on screen

While the Stage is visible and nonempty, every turn and steer on every provider MUST carry a
short note on layout, panes, highlights, selection and measured visible lines per active tab
when available. The thread MUST NOT display the note. An adapter MAY omit it only if the
conversation last received the same note. An empty or hidden Stage MUST supply no note.

#### Scenario: the user asks about selected lines

- **WHEN** the user selects lines in an open file and asks "why does this fail?"
- **THEN** the agent knows the file and the lines
- **AND** the thread shows only the user's own words

#### Scenario: the user goes back to an earlier view

- **WHEN** the Stage shows the diff, then a file, then the diff again
- **THEN** the agent is told about the diff again

#### Scenario: nothing is on the Stage

- **WHEN** a turn starts while the Stage is empty or hidden
- **THEN** its prompt says nothing about the Stage

### Requirement: the agent knows what the screen measures

Clients that may change the Stage MUST report changes after the view settles. Reports include
window width, chat share, pane widths, file tree visibility, HTML height and page or diagram
readiness. File and diff panes MUST report visible source line bounds and count visible code
rows, excluding folded gaps and counting split rows once. The Android app MUST NOT report measurements.

#### Scenario: a split diff crosses file boundaries

- **WHEN** a split diff shows rows from two files
- **THEN** the report counts the visible rows and measures one code column but omits line bounds
- **AND** when only one file is in view, the bounds use only the new side

#### Scenario: panes are too narrow

- **WHEN** three files are open in a small window and the agent reads the Stage
- **THEN** it sees each pane's width and the lines in view

#### Scenario: the user scrolls a long file

- **WHEN** the user scrolls without a pause
- **THEN** nothing is sent until they stop

### Requirement: the server knows whether the Stage covers the chat

Clients that may change the Stage MUST report whether their window shows it in a sheet over the chat,
whether the Stage is in view in it, and whether they scale code. A Stage behind another tab MUST count
as closed, and the sheet MUST then keep that tab's width. The server MUST keep the last report over
changes of the Stage, except that a sheet closed on the phone alone ends with another layout, focus or
pane. The agent's note MUST then say that the screen has no room for both.

#### Scenario: a phone with a split Stage

- **WHEN** the layout is split and the phone reports an open sheet
- **THEN** the server takes the chat to be covered, whatever the agent changes next

#### Scenario: a browser preview in front of the Stage

- **WHEN** a phone's sheet shows a preview, a diagram opens, and the user goes back to the preview
- **THEN** the sheet has the preview's own width and controls, and the Stage is reported as closed

### Requirement: the client on the call speaks for the user

While a client is on a thread's live call and follows its Stage, what it reports of its window, its
sidebar and the lines in view MUST be taken for what the user sees, whatever the thread's other clients
report. What it does not measure MUST count as unknown, and a Stage out of view on it as hidden, for the
agent too. That MUST end when the call ends or goes on at another client, and when the client leaves the
thread or its connection is lost.

#### Scenario: a call from a phone while a desktop shows the thread

- **WHEN** the phone on the call shows the Stage in a sheet, and the desktop reports after it
- **THEN** a spoken request gets the actions for the phone
- **AND** the agent hears nothing of the lines in view on the desktop

#### Scenario: the agent brings back a Stage that the phone has closed

- **WHEN** the user on the call closed the Stage on the phone, and the agent asks for the layout it has already
- **THEN** the Stage opens on the phone
- **AND** until then the tools say that only the chat is in view

#### Scenario: the phone disappears

- **WHEN** the phone loses its connection during the call and the desktop reports
- **THEN** the desktop's report counts

### Requirement: a report is not a change

A report MUST NOT count as a revision, reach subscribers, or be taken as an arrangement. It MUST be
dropped once anything but the user's selection changes, and clients MUST then measure again, even when
the result is the same. One measured before that change MUST be ignored. A report with a pane twice or an impossible size MUST be refused.
An empty or hidden Stage MUST return immediately without measurements.

#### Scenario: a report arrives late

- **WHEN** a report from before the chat's width changed arrives after it, with the same panes
- **THEN** it is ignored

#### Scenario: a file is closed and opened again

- **WHEN** a file is closed and opened again in the same pane
- **THEN** what was measured before it closed is gone, and the client reports it anew

### Requirement: wait for the requested arrangement

With an open Stage and a connected web or desktop viewer, `t3_stage_read` and `t3_stage_show`
with `observe: true` MUST wait up to 1.5 seconds for a report for the requested arrangement.
They MUST return as soon as the active pane is measured and MUST NOT wait without a workspace viewer.
If superseded or still waiting at timeout, they MUST return `viewportPending: true`
without borrowing measurements from another arrangement.

#### Scenario: the agent reads right after showing another file

- **WHEN** the agent shows a file in pane 2 and reads the Stage before the screen was measured again
- **THEN** the read returns the report as soon as the viewer measures the new arrangement

#### Scenario: the code takes longer to paint than the pane

- **WHEN** a file or diff reports its width while its rows are still loading
- **THEN** observation continues within the same deadline
- **AND** a highlighted file remains pending until both line bounds and highlight visibility are measured

#### Scenario: a viewer does not respond

- **WHEN** no matching report arrives within 1.5 seconds
- **THEN** the read returns with `viewportPending: true` and no stale measurements

### Requirement: show and observe in one call

An observed show MUST give the active pane's measured `visibleLines` and `visibleRows` when available.
For measured highlights it MUST list the requested ranges missing from the screen in `missingHighlights`
and those only partly shown in `partiallyVisibleHighlights`. An ordinary show MUST NOT wait and MAY
include these diagnostics when already measured.

#### Scenario: an agent checks a reveal in one call

- **WHEN** the agent shows lines 10–20 and 50–51 with `observe: true` and only lines 14–40 are visible
- **THEN** the result lists 10–20 as partially visible and 50–51 as missing

### Requirement: the Stage fits the client

Beside the chat, web and desktop MUST show up to two columns of panes from 980 pixels, three from 1600
and four from 2200. With the chat hidden, they MUST show up to two from 980 pixels, three from 1280
and four from 1440. Below 980 pixels they MUST show one pane in a sheet that covers the whole window,
in the split layout too, with a labeled button back to the chat. The focused pane MUST stay
visible and tabs from other panes MUST remain accessible.

#### Scenario: a narrower window

- **WHEN** a three-pane Stage is resized to a window narrower than 980 pixels
- **THEN** the focused item is still visible and the other items can be selected in the sheet

#### Scenario: the way back to the chat on a phone

- **WHEN** a Stage in the split layout is open on a phone and the user presses Chat
- **THEN** the chat is shown, and nothing on the Stage is closed
- **AND** on a touch screen the keyboard stays closed, also when the message box had the focus before

#### Scenario: four columns

- **WHEN** four panes share one row in a window of 1500 pixels and the user hides the chat
- **THEN** all four are shown side by side

### Requirement: the Stage on Android

The Android app MUST display one item at a time, with the items of every pane as tabs, on a page over the
thread, or beside the thread where the window has a column for it. The page MUST stay in the app's window, so
that it never covers a call's controls. The Stage MUST stay closed when a thread first opens, until the user
taps Stage, a call moves there, or a new visible revision arrives. Closing it MUST leave the shared layout alone.

#### Scenario: a desktop already has a Stage open

- **WHEN** the user opens that thread on Android
- **THEN** its chat and Stage action are available
- **AND** opening and closing the Stage on Android leaves the desktop pane arrangement intact

#### Scenario: Back beside the thread

- **WHEN** the Stage is in a column beside the thread and the user goes back
- **THEN** the Stage closes, and the thread stays

### Requirement: a closed Stage stays closed

A Stage the user closed on Android MUST stay closed when only the user's selected lines, the
chat's width, the rows or the sidebar change on another client, or when highlights only go away.

#### Scenario: the user selects lines on their desktop

- **WHEN** the Stage was closed on Android and the user selects lines in the file on their desktop
- **THEN** it stays closed, until something else is shown

#### Scenario: a presentation ends while the user types

- **WHEN** the user went back to the chat, and the agent takes its highlights off the Stage
- **THEN** the chat stays in view

### Requirement: panes leave room for what they show

A pane MUST start with its file tree closed when the agent opened the file, when it shares the Stage
with another pane, in any grid, or when it is narrower than 560 pixels. The user MUST be able to open the tree
there, and one they opened MUST stay when they pick another file. An HTML page MUST have the size of its pane as its
window, and scroll in it when it is longer. While a Stage is open, one button on web and desktop MUST
hide the chat and show it again.

#### Scenario: an agent opens two files side by side

- **WHEN** the agent shows two files in two panes
- **THEN** both start without a file tree, and the user can open it in either

#### Scenario: the user hides the chat

- **WHEN** the user presses Hide chat beside a Stage, and then Show chat
- **THEN** the Stage fills the width, and then the chat is back at the width it had

### Requirement: a closed panel remembers a hidden chat

Closing the right panel MUST show the chat. If a Stage had hidden it, reopening the panel with its
toggle MUST hide it again. A file the user opens from the chat MUST open beside it. Showing the
chat, an agent's split layout, or closing the Stage's last tab MUST end this, also while a terminal
stays open. A maximized tab that is not on
the Stage, such as a terminal, MUST NOT count as a Stage that hides the chat.

#### Scenario: the last tab closes

- **WHEN** the Stage hides the chat, the user closes its last tab, and then opens a file from the chat
- **THEN** the file opens beside the chat

#### Scenario: the panel is toggled twice

- **WHEN** the Stage hides the chat and the user closes and reopens the right panel
- **THEN** the Stage fills the width again

#### Scenario: the user had shown the chat

- **WHEN** the user presses Show chat, then closes and reopens the right panel
- **THEN** the chat stays beside the Stage

### Requirement: source highlights and selections

A source viewer MUST scroll to the first line of the Stage highlight and mark every
range, first and last line included. On web and desktop that line MUST land in the upper third
of the view unless the agent asked for another place. The viewer MUST show a highlight label when one
is provided. Web and desktop MUST send the user's selected lines back to the shared Stage.

#### Scenario: an agent highlights a range

- **WHEN** the Stage shows a file with lines 12 through 16 and a label
- **THEN** line 12 is brought into view, lines 12 through 16 are marked, and the label appears above the source

#### Scenario: the user asks about a selection from the composer

- **WHEN** the user selects lines in a file and clicks into the composer
- **THEN** the selected lines stay on the shared Stage until another selection, Escape, or the file closes

### Requirement: painting a quote

A quote MUST be painted on its own, over the text and without a change to it, and its line marked less
strongly. Where that cannot be done, or the line has changed, the viewer MUST mark the whole line.

#### Scenario: the quoted line was edited

- **WHEN** the user changes a line after an agent quoted part of it, and the file is shown again
- **THEN** the whole line is marked

#### Scenario: a quote in a browser's own capture

- **WHEN** an agent captures a pane with a quoted expression
- **THEN** the image has the expression painted as on screen, and the file's rows were not changed for it

### Requirement: a highlight past what is loaded

A client that loads only part of a large file MUST NOT mark a line of that part for a highlight after it.
It MUST say that highlighted lines are past the part shown, and MUST still mark what is loaded of one.
This MUST also hold when the loaded part ends within a line.

#### Scenario: a line past the first megabyte on Android

- **WHEN** an agent highlights line 40,000 of a file whose loaded part ends at line 30,000
- **THEN** no line is marked, and the app says that the highlight is further on

#### Scenario: a quote on the line where the loaded part ends

- **WHEN** the loaded part ends with `start` of the line `startneedle`, and an agent quotes `needle`
- **THEN** `start` is not marked, and the app says that the highlight is further on

### Requirement: compare distant lines

A file MAY have up to 20 inclusive folds. Explicit ranges MUST override `foldUnfocused`, which
folds gaps longer than ten lines with three lines of context per side. Each fold MUST show a count
and expand on activation. Folds MUST exclude all highlights. Scrolling to a hidden line MUST
reveal it. `foldedRanges: []` MUST expand all folds without clearing highlights. Reports MUST give
active folds and the visible parts of highlights in original line numbers.

#### Scenario: the agent changes only the folds

- **WHEN** an agent updates folds on a highlighted file without a scroll target
- **THEN** the viewer MUST reveal the first existing highlight again

#### Scenario: comparing two parts of one file

- **WHEN** an agent highlights 10–20 and 409–417 with automatic folding
- **THEN** a single expandable row replaces 24–405
- **AND** if both marks fit, the screen report lists both visible ranges

#### Scenario: opening the second of two folds

- **WHEN** a reader scrolls away from the first highlight and expands a later fold
- **THEN** the top visible source line stays in place when possible

### Requirement: a folded file still looks like the file

On web and desktop a folded file MUST keep the syntax colors, line numbers, highlights and text
selection it has without folds, unless it is too large to have colors at all. The row of a fold MUST
have its expander in the line-number column, with a chevron, and the keyboard MUST reach it. Folds that
touch MUST be one row and open together. Text copied across a fold MUST have the lines it hides.

#### Scenario: folding does not cost the colors

- **WHEN** an agent folds a TypeScript file between two highlights
- **THEN** both parts keep the colors and the highlight they had before

#### Scenario: one of two folds that touch is opened

- **WHEN** lines 7–20 and 21–46 are folded, and the agent scrolls to line 10
- **THEN** all of 7–46 opens on every client

#### Scenario: another client leaves half of a row folded

- **WHEN** a client draws 7–46 as one row and then receives only 21–46
- **THEN** lines 7–20 are shown, and the line the reader is at stays in place

#### Scenario: all of a file is folded

- **WHEN** an agent folds lines 1–3 of a file with three lines
- **THEN** one row with the count 3 is shown and no line, and the report has the fold 1–3

### Requirement: navigate the active chat

A thread's agent MUST be able to scroll its visible chat up or down by a fraction or multiple
of a page, move to either end, or reveal a message by id or case-insensitive search.
A search MUST choose the first match unless the agent asks for the latest. A jump MUST briefly
mark the destination and return its id and a short excerpt. Navigation MUST NOT change the Stage
revision or replay when another viewer opens the thread.

#### Scenario: returning to a checklist

- **WHEN** the agent asks for the first message containing "checklist"
- **THEN** a viewer of that thread loads the matching history and reveals the message
- **AND** the agent receives confirmation from that viewer
- **AND** Zen mode keeps the destination visible until the next navigation

#### Scenario: jumping to a missing message

- **WHEN** the requested message id is absent from this thread
- **THEN** the server returns `missing-message` without dispatching a jump

#### Scenario: navigating a list with only item anchors

- **WHEN** only a viewer with list anchors is active
- **THEN** it supports the top, bottom and message jumps
- **AND** a relative scroll returns `unsupported`

### Requirement: scroll a Stage pane by a page

On web and desktop, an agent and a live call MUST be able to scroll what a visible Stage pane shows, by
pages or to either end. The client MUST say when it did not move. An HTML page MUST scroll itself, only at
the request of the window that holds its frame, and MUST answer with no more than whether it moved.

#### Scenario: a page at its end

- **WHEN** an agent scrolls a pane down that shows the end of an HTML page
- **THEN** the agent is told that there is nothing more that way, and neither the page nor the chat moves

#### Scenario: a page that was published by an earlier version

- **WHEN** it was published before pages could scroll themselves, and an agent or a call scrolls its pane
- **THEN** nothing moves, and nobody is told that it did

#### Scenario: two windows show the thread

- **WHEN** two windows show the same Stage and a pane is scrolled this way
- **THEN** only the one that connected last scrolls

#### Scenario: another frame asks a page to scroll

- **WHEN** a script or a frame inside the page sends it the same message
- **THEN** the page stays where it is

### Requirement: capture a visible workspace on demand

Only an explicit screenshot request by a full-access agent in the thread MAY return an image of
a visible Stage pane or the T3 window. The client MUST bound the JPEG to 1600 pixels per edge and
384 KiB before sending it. The reply MUST identify the requested scope and the item for a pane.
Unavailable viewers, hidden panes, failed captures and unanswered requests MUST fail within eight
seconds of dispatch. Images MUST NOT enter Stage snapshots, viewport reports or automatic turn context.

#### Scenario: a viewer leaves during a capture

- **WHEN** a capture is pending and that viewer leaves the thread
- **THEN** the request fails and a late reply cannot satisfy a later request

#### Scenario: a browser screenshot omits embedded content

- **WHEN** a browser capture leaves out an HTML page, file frame or MCP app
- **THEN** the image labels each omission without reading the frame
- **AND** the reply names the affected Stage panes and explains that the user sees the content normally and a retry will omit it again

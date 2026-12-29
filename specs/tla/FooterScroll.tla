--------------------------- MODULE FooterScroll ---------------------------
EXTENDS Integers, Sequences

\* TLC: run FooterScroll.cfg, then change Guard to FALSE to reproduce #9985.
\* The visible rows and the native history are separate. Row contents stand
\* for already wrapped lines, so a resize can change the frame and the height.
CONSTANT Guard
VARIABLES height, mode, queued, edited, held, history, screen
vars == <<height, mode, queued, edited, held, history, screen>>

Frame(m, q, e) ==
    (CASE m = "off" -> <<>>
       [] m = "detached" -> <<IF e THEN "D*" ELSE "D">>
       [] OTHER -> <<IF e THEN "R*" ELSE "R", "output", "output">>)
    \o [i \in 1..q |-> "queued"] \o <<"editor", "footer">>
Rows == Frame(mode, queued, edited)
Visible(rows, top) == SubSeq(rows, top + 1, Len(rows))
Prefix(rows, n) == SubSeq(rows, 1, n)
Bottom(rows, h) == IF Len(rows) > h THEN Len(rows) - h ELSE 0

Init ==
    /\ height = 5 /\ mode = "detached" /\ queued = 0
    /\ edited = FALSE /\ held = FALSE
    /\ history = <<>> /\ screen = Rows

\* A fast scroll emits delta old rows, whereas the ordinary redraw emits
\* only the departing rows of the NEW transcript. Ignore optional fast-path
\* vetoes (images, mutation budget, etc.) to check a superset of plans.
Paint(m, q, e, h, replay) ==
    LET next == Frame(m, q, e)
        delta == Len(next) - Len(Rows)
        oldTop == Len(history)
        bottom == Bottom(next, h)
        full == replay \/ h # height \/ oldTop > Len(next) - 2
        top == IF full \/ bottom > oldTop THEN bottom ELSE oldTop
        advance == top - oldTop
        first == Prefix(next, oldTop)
        fast == /\ ~full /\ advance > 0 /\ delta > 0 /\ delta < h
                /\ Prefix(screen, advance) = SubSeq(next, oldTop + 1, top)
                /\ (~Guard \/ advance = delta)
        prior == IF held /\ ~full THEN history ELSE first
    IN  /\ mode' = m /\ queued' = q /\ edited' = e /\ height' = h
        /\ history' = IF full THEN Prefix(next, top)
                      ELSE IF fast THEN prior \o Prefix(screen, delta)
                      ELSE prior \o SubSeq(next, oldTop + 1, top)
        /\ screen' = Visible(next, top)
        /\ UNCHANGED held

Queue == \E q \in 0..4 : Paint(mode, q, edited, height, FALSE)
Tool == \E m \in {"off", "running", "detached"} : Paint(m, queued, edited, height, FALSE)
Update == Paint(mode, queued, ~edited, height, FALSE)
Resize == \E h \in 4..6 : Paint(mode, queued, edited, h, TRUE)
Scroll == Paint(mode, queued, edited, height, TRUE)
Hold == /\ held' = ~held /\ UNCHANGED <<height, mode, queued, edited, history, screen>>
Next == Queue \/ Tool \/ Update \/ Resize \/ Scroll \/ Hold

NoContentBelowFooter ==
    LET buffer == history \o screen
    IN  /\ buffer[Len(buffer)] = "footer"
        /\ \A i \in 1..(Len(buffer)-1) : buffer[i] # "footer"
LiveAreaStaysOnScreen ==
    /\ Len(screen) <= height
    /\ \A i \in DOMAIN history : history[i] \notin {"editor", "footer"}
=============================================================================

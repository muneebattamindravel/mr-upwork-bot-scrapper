; Cloudflare checkbox click - human-like pointer movement.
;
; Usage:
;   click.ahk              -> legacy fallback, estimates position from screen size
;   click.ahk <X> <Y>      -> clicks exact SCREEN coordinates (preferred)
;
; cloudflareSolver.js reads the Turnstile iframe's real bounding box from the
; DOM and passes screen coordinates, so the click no longer guesses.
;
; Movement model: quadratic bezier with a randomised control point (curved
; path, never a straight line), ease-in-out speed, hand tremor that fades as
; the pointer closes in, optional overshoot-and-settle, and a click with a
; real press duration instead of an instant down+up.

#NoEnv
#SingleInstance, Force
SetBatchLines, -1
SetMouseDelay, -1
CoordMode, Mouse, Screen

argX = %1%
argY = %2%

SysGet, ScreenWidth, 78
SysGet, ScreenHeight, 79

if (argX != "" and argY != "") {
    targetX := argX + 0
    targetY := argY + 0
} else {
    ; Legacy fallback: Electron window is left half of the screen.
    windowWidth  := ScreenWidth / 2
    windowHeight := ScreenHeight
    targetX := Round(windowWidth  * 0.27)
    targetY := Round(windowHeight * 0.37)
}

; Land on a slightly different pixel every time. A real person never hits
; the exact same coordinate twice.
Random, jitterX, -4, 4
Random, jitterY, -3, 3
targetX := targetX + jitterX
targetY := targetY + jitterY

; Pause before acting, as if reading the page.
Random, preDelay, 350, 1100
Sleep, %preDelay%

MouseGetPos, startX, startY

; Randomised control point bends the path into an arc.
Random, ctrlOffX, -120, 120
Random, ctrlOffY, -90, 90
ctrlX := ((startX + targetX) / 2) + ctrlOffX
ctrlY := ((startY + targetY) / 2) + ctrlOffY

Random, steps, 26, 42
Loop, %steps%
{
    t := A_Index / steps

    ; Ease-in-out: accelerate away, decelerate into the target.
    if (t < 0.5)
        e := 2 * t * t
    else
        e := -1 + (4 - 2 * t) * t

    u := 1 - e
    px := (u * u * startX) + (2 * u * e * ctrlX) + (e * e * targetX)
    py := (u * u * startY) + (2 * u * e * ctrlY) + (e * e * targetY)

    ; Tremor, strongest early and fading to zero on approach.
    tremor := Round(3 * (1 - e))
    if (tremor > 0)
    {
        Random, tx, -%tremor%, %tremor%
        Random, ty, -%tremor%, %tremor%
        px := px + tx
        py := py + ty
    }

    MouseMove, % Round(px), % Round(py), 0
    Random, stepSleep, 4, 14
    Sleep, %stepSleep%
}

; Most of the time, overshoot slightly then correct back.
Random, overshootRoll, 1, 100
if (overshootRoll <= 65)
{
    Random, oX, -7, 7
    Random, oY, -5, 5
    MouseMove, % targetX + oX, % targetY + oY, 0
    Random, correctDelay, 40, 110
    Sleep, %correctDelay%
    MouseMove, %targetX%, %targetY%, 0
}

; Settle before pressing.
Random, settle, 120, 420
Sleep, %settle%

; Press with a realistic hold time rather than an instant click.
Click, Down
Random, holdTime, 55, 145
Sleep, %holdTime%
Click, Up

; Drift away afterwards instead of teleporting.
Random, postDelay, 200, 600
Sleep, %postDelay%

MouseGetPos, curX, curY
Random, awayX, 150, % ScreenWidth - 150
Random, awayY, 150, % ScreenHeight - 150
Random, awaySteps, 12, 20
Loop, %awaySteps%
{
    t := A_Index / awaySteps
    px := curX + (awayX - curX) * t
    py := curY + (awayY - curY) * t
    MouseMove, % Round(px), % Round(py), 0
    Random, s2, 5, 15
    Sleep, %s2%
}

ExitApp

#!/usr/bin/env python3
"""Draw a temporary highlight ring where the agent is working.

Borrowed from the "agent pointer" idea in the newer computer-use MCP servers:
when an agent moves or clicks, a human watching the screen should see where it
is about to act instead of wondering why the cursor is moving.

The window is borderless, topmost and self-destructs after `duration_ms`. It
does not accept input and cannot intercept clicks by design, but it does sit
over the screen for that moment — keep the duration short (a few hundred ms).

`--dry` prints the geometry it would draw and exits, so the wiring can be
tested on a headless runner.
"""

import argparse
import json
import platform
import sys

# Background of the flash panel: dark so the ring reads on light and dark UIs.
PANEL = "#101010"


def geometry(x, y, radius):
    """Window origin so a ring of `radius` is centred on (x, y)."""
    radius = max(4, int(radius))
    return {"size": radius * 2, "left": int(x) - radius, "top": int(y) - radius, "radius": radius}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Flash a highlight ring at a screen coordinate.")
    parser.add_argument("x", type=int)
    parser.add_argument("y", type=int)
    parser.add_argument("--radius", type=int, default=36)
    parser.add_argument("--duration-ms", type=int, default=700)
    parser.add_argument("--color", default="#ff2d55")
    parser.add_argument("--dry", action="store_true", help="print the plan without opening a window")
    args = parser.parse_args(argv)

    geo = geometry(args.x, args.y, args.radius)
    plan = {
        "x": args.x,
        "y": args.y,
        "radius": geo["radius"],
        "duration_ms": max(50, min(int(args.duration_ms), 5000)),
        **geo,
        "platform": platform.system().lower(),
    }
    if args.dry:
        print(json.dumps({**plan, "dry": True, "shown": False}))
        return 0

    try:
        import tkinter as tk
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({**plan, "shown": False, "error": f"tkinter unavailable: {exc}"}))
        return 1

    try:
        root = tk.Tk()
        size = geo["size"]
        root.geometry(f"{size}x{size}+{max(0, geo['left'])}+{max(0, geo['top'])}")
        root.configure(bg=PANEL)
        try:
            root.attributes("-topmost", True)
        except Exception:  # noqa: BLE001
            pass
        try:
            root.attributes("-alpha", 0.85)
        except Exception:  # noqa: BLE001
            pass

        canvas = tk.Canvas(root, width=size, height=size, highlightthickness=0, bg=PANEL)
        canvas.pack()
        canvas.create_oval(3, 3, size - 4, size - 4, outline=args.color, width=3)
        canvas.create_oval(
            geo["radius"] - 4, geo["radius"] - 4, geo["radius"] + 4, geo["radius"] + 4,
            fill=args.color, outline=args.color,
        )

        # Draw it once BEFORE going borderless: on macOS a Tk window that is
        # overrideredirect'd before its first map never appears at all (verified
        # on Tk 9.0 — no window, no error). update() -> overrideredirect -> lift.
        root.update()
        try:
            root.overrideredirect(True)
        except Exception:  # noqa: BLE001
            pass
        root.lift()
        root.update()
        root.after(plan["duration_ms"], root.destroy)
        root.mainloop()
        print(json.dumps({**plan, "shown": True, "dry": False}))
        return 0
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({**plan, "shown": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())

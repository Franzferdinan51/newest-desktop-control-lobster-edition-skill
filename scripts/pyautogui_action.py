#!/usr/bin/env python3
import base64
import io
import json
import sys
import time


def main():
    # Use sys.stdin.buffer.read() for reliable binary stdin on Windows (Node.js
    # spawns Python with a pipe that can return empty from sys.stdin.read()
    # but always works via sys.stdin.buffer). Safe on macOS/Linux too.
    stdin_data = sys.stdin.buffer.read() if hasattr(sys.stdin, 'buffer') else sys.stdin.read()
    request = json.loads(stdin_data or b"{}")
    action = request.get("action")
    args = request.get("args", {})

    import pyautogui

    pyautogui.FAILSAFE = False
    pyautogui.PAUSE = 0

    # confidence= requires OpenCV. Without it pyautogui raises
    # NotImplementedError, so template matching must fall back to exact match
    # instead of failing outright.
    try:
        import cv2  # noqa: F401
        HAS_OPENCV = True
    except Exception:
        HAS_OPENCV = False

    NOT_FOUND = getattr(pyautogui, "ImageNotFoundException", None)

    def locate(image_path, confidence):
        """Return a Box or None (not found). Raises on real errors."""
        try:
            if HAS_OPENCV:
                return pyautogui.locateOnScreen(image_path, confidence=confidence)
            return pyautogui.locateOnScreen(image_path)
        except Exception as exc:
            if NOT_FOUND is not None and isinstance(exc, NOT_FOUND):
                return None
            raise

    if action == "screenshot":
        region = args.get("region")
        image = pyautogui.screenshot(region=tuple(region) if region else None)
        output = io.BytesIO()
        image.save(output, format="PNG")
        print(json.dumps({"image": base64.b64encode(output.getvalue()).decode("ascii")}))
        return

    if action == "mouse_move":
        requested = (args["x"], args["y"])
        pyautogui.moveTo(args["x"], args["y"], duration=args.get("duration", 0))
        result = {"ok": True, "requested": list(requested)}
        if args.get("verify"):
            actual = pyautogui.position()
            result["actual"] = [actual.x, actual.y]
            result["drift"] = [actual.x - requested[0], actual.y - requested[1]]
        print(json.dumps(result))
        return

    if action == "mouse_click":
        click_duration = args.get("duration", 0.05)
        if "x" in args and "y" in args:
            pyautogui.moveTo(args["x"], args["y"], duration=click_duration)
            pyautogui.click(button=args.get("button", "left"), clicks=args.get("clicks", 1))
        else:
            pyautogui.click(button=args.get("button", "left"), clicks=args.get("clicks", 1))
        result = {"ok": True}
        if args.get("verify"):
            actual = pyautogui.position()
            result["actual"] = [actual.x, actual.y]
        print(json.dumps(result))
        return

    if action == "mouse_scroll":
        pyautogui.scroll(args.get("amount", -3))
        print(json.dumps({"ok": True}))
        return

    if action == "keyboard_type":
        pyautogui.write(args["text"], interval=args.get("interval", 0))
        print(json.dumps({"ok": True}))
        return

    if action == "keyboard_press":
        pyautogui.press(args["key"])
        print(json.dumps({"ok": True}))
        return

    if action == "keyboard_hotkey":
        pyautogui.hotkey(*args["keys"])
        print(json.dumps({"ok": True}))
        return

    if action == "cursor_position":
        pos = pyautogui.position()
        print(json.dumps({"x": pos.x, "y": pos.y}))
        return

    if action == "screen_size":
        size = pyautogui.size()
        print(json.dumps({"width": size.width, "height": size.height}))
        return

    if action == "pixel_color":
        image = pyautogui.screenshot(region=(args["x"], args["y"], 1, 1))
        r, g, b = image.getpixel((0, 0))[:3]
        print(json.dumps({"r": r, "g": g, "b": b}))
        return

    if action == "mouse_drag":
        pyautogui.dragTo(args["x"], args["y"], duration=args.get("duration", 0.5), button=args.get("button", "left"))
        print(json.dumps({"ok": True}))
        return

    if action == "ocr":
        try:
            import pytesseract
            region = args.get("region")
            lang = args.get("language", "eng")
            image = pyautogui.screenshot(region=tuple(region) if region else None)
            text = pytesseract.image_to_string(image, lang=lang)
            print(json.dumps({"text": text.strip()}))
        except Exception as e:
            print(json.dumps({"error": str(e), "text": ""}))
        return

    if action == "zoom":
        # Crop a screen region and upscale it: small UI text becomes readable
        # (and OCR-able) without sending the whole screen.
        try:
            import io
            import pytesseract
            from PIL import Image

            region = args.get("region")
            if not region or len(region) != 4:
                raise ValueError("zoom needs region [x, y, width, height]")
            scale = float(args.get("scale", 2.0))
            scale = max(1.0, min(6.0, scale))
            image = pyautogui.screenshot(region=tuple(int(v) for v in region))
            zoomed = image.resize(
                (max(1, int(image.width * scale)), max(1, int(image.height * scale))),
                Image.LANCZOS,
            )
            buffer = io.BytesIO()
            zoomed.save(buffer, format="PNG")
            payload = {"image": base64.b64encode(buffer.getvalue()).decode("ascii"),
                       "width": zoomed.width, "height": zoomed.height, "scale": scale}
            if args.get("ocr"):
                payload["text"] = pytesseract.image_to_string(zoomed).strip()
            print(json.dumps(payload))
        except Exception as e:
            print(json.dumps({"error": str(e)}))
        return

    if action == "ocr_words":
        # Word-level OCR with boxes: lets an agent click visible text
        # ("the Save button says Save") instead of guessing pixels.
        try:
            import pytesseract
            from pytesseract import Output

            region = args.get("region")
            lang = args.get("language", "eng")
            min_conf = float(args.get("min_conf", 40))
            offset_x, offset_y = 0, 0
            if region:
                offset_x, offset_y = int(region[0]), int(region[1])
            image = pyautogui.screenshot(region=tuple(region) if region else None)
            data = pytesseract.image_to_data(image, lang=lang, output_type=Output.DICT)
            words = []
            for i, text in enumerate(data.get("text", [])):
                word = (text or "").strip()
                if not word:
                    continue
                try:
                    conf = float(data["conf"][i])
                except (TypeError, ValueError):
                    conf = -1.0
                if conf < min_conf:
                    continue
                left = int(data["left"][i]) + offset_x
                top = int(data["top"][i]) + offset_y
                width = int(data["width"][i])
                height = int(data["height"][i])
                words.append({
                    "text": word,
                    "conf": round(conf, 1),
                    "left": left,
                    "top": top,
                    "width": width,
                    "height": height,
                    "cx": left + width // 2,
                    "cy": top + height // 2,
                })
            print(json.dumps({"words": words, "count": len(words)}))
        except Exception as e:
            print(json.dumps({"error": str(e), "words": [], "count": 0}))
        return

    if action == "mouse_double_click":
        if "x" in args and "y" in args:
            pyautogui.doubleClick(args["x"], args["y"], button=args.get("button", "left"))
        else:
            pyautogui.doubleClick(button=args.get("button", "left"))
        print(json.dumps({"ok": True}))
        return

    if action == "mouse_hover":
        pyautogui.moveTo(args["x"], args["y"], duration=args.get("duration", 0.1))
        print(json.dumps({"ok": True}))
        return

    if action == "right_click":
        if "x" in args and "y" in args:
            pyautogui.rightClick(args["x"], args["y"])
        else:
            pyautogui.rightClick()
        print(json.dumps({"ok": True}))
        return

    if action == "focus_window":
        try:
            import pygetwindow as gw
            title = args.get("title")
            if title:
                wins = gw.getWindowsWithTitle(title)
                if wins:
                    wins[0].activate()
                    wins[0].restore()
                    print(json.dumps({"ok": True, "found": True}))
                    return
            print(json.dumps({"ok": False, "found": False, "error": "window not found"}))
        except Exception as e:
            print(json.dumps({"error": str(e), "ok": False}))
        return

    if action == "middle_click":
        if "x" in args and "y" in args:
            pyautogui.middleClick(args["x"], args["y"])
        else:
            pyautogui.middleClick()
        print(json.dumps({"ok": True}))
        return

    if action == "wait_for_image":
        try:
            image_path = args.get("image_path")
            if not image_path:
                print(json.dumps({"error": "image_path required", "found": False}))
                return
            timeout = max(0.0, float(args.get("timeout", 10)))
            confidence = float(args.get("confidence", 0.9))
            start = time.monotonic()
            while time.monotonic() - start < timeout:
                # A bare `except: pass` hid missing-OpenCV and bad-template
                # errors and polled until timeout reporting found:false. Only
                # "not on screen yet" is retried now; real errors surface.
                loc = locate(image_path, confidence)
                if loc:
                    center = pyautogui.center(loc)
                    print(json.dumps({"found": True, "x": center.x, "y": center.y}))
                    return
                time.sleep(0.5)
            print(json.dumps({"found": False, "confidence_ignored": not HAS_OPENCV}))
        except Exception as e:
            print(json.dumps({"error": str(e), "found": False}))
        return

    if action == "screenshot_window":
        try:
            import pygetwindow as gw
            title = args.get("title")
            if title:
                wins = gw.getWindowsWithTitle(title)
                if wins:
                    win = wins[0]
                    win.activate()
                    time.sleep(0.3)
                    region = (win.left, win.top, win.width, win.height)
                    image = pyautogui.screenshot(region=region)
                    output = io.BytesIO()
                    image.save(output, format="PNG")
                    print(json.dumps({"image": base64.b64encode(output.getvalue()).decode("ascii"), "region": list(region)}))
                    return
            print(json.dumps({"error": "window not found"}))
        except Exception as e:
            print(json.dumps({"error": str(e)}))
        return

    if action == "get_window_info":
        try:
            import pygetwindow as gw
            title = args.get("title")
            if title:
                wins = gw.getWindowsWithTitle(title)
                if wins:
                    win = wins[0]
                    print(json.dumps({
                        "found": True,
                        "title": win.title,
                        "left": win.left,
                        "top": win.top,
                        "width": win.width,
                        "height": win.height,
                        "isActive": win.isActive,
                        "isMinimized": win.isMinimized,
                        "isMaximized": win.isMaximized
                    }))
                    return
            print(json.dumps({"found": False}))
        except Exception as e:
            print(json.dumps({"error": str(e), "found": False}))
        return

    if action == "key_down":
        pyautogui.keyDown(args["key"])
        print(json.dumps({"ok": True}))
        return

    if action == "key_up":
        pyautogui.keyUp(args["key"])
        print(json.dumps({"ok": True}))
        return

    if action == "get_active_window":
        # pygetwindow is Windows-only, so on macOS/Linux this tool used to
        # answer {title: null, note: "pygetwindow not installed"} — broken on
        # the primary host. Use the platform's own frontmost-app query instead.
        import platform
        import subprocess

        system = platform.system()
        if system == "Darwin":
            script = (
                'tell application "System Events" to tell (first application process whose frontmost is true) '
                'to return (name as text) & "||" & (bundle identifier as text)'
            )
            try:
                out = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=5)
                name, _, bundle = (out.stdout or "").strip().partition("||")
                if out.returncode == 0 and name:
                    geometry = {}
                    geo = (
                        'tell application "System Events" to tell (first application process whose frontmost is true) '
                        'to tell (first window whose subrole is "AXStandardWindow") '
                        'to return (position as text) & "||" & (size as text)'
                    )
                    g = subprocess.run(["osascript", "-e", geo], capture_output=True, text=True, timeout=5)
                    if g.returncode == 0 and "||" in (g.stdout or ""):
                        pos, _, size = g.stdout.strip().partition("||")
                        try:
                            left, top = [int(float(v)) for v in pos.strip("{} ").split(",")]
                            width, height = [int(float(v)) for v in size.strip("{} ").split(",")]
                            geometry = {"left": left, "top": top, "width": width, "height": height}
                        except Exception:
                            geometry = {}
                    print(json.dumps({"title": name, "app": name, "bundle_id": bundle or None, **geometry}))
                    return
            except Exception as exc:
                print(json.dumps({"title": None, "error": str(exc)}))
                return
        elif system == "Linux":
            try:
                out = subprocess.run(["xdotool", "getactivewindow", "getwindowname"], capture_output=True, text=True, timeout=5)
                if out.returncode == 0 and out.stdout.strip():
                    print(json.dumps({"title": out.stdout.strip()}))
                    return
            except Exception:
                pass
        try:
            import pygetwindow as gw
            win = gw.getActiveWindow()
            if win:
                print(json.dumps({"title": win.title, "left": win.left, "top": win.top, "width": win.width, "height": win.height}))
            else:
                print(json.dumps({"title": None}))
        except Exception as exc:
            print(json.dumps({"title": None, "error": str(exc)}))
        return

    if action == "find_image":
        try:
            image_path = args.get("image_path")
            if not image_path:
                print(json.dumps({"error": "image_path required"}))
                return
            confidence = float(args.get("confidence", 0.9))
            location = locate(image_path, confidence)
            if location:
                center = pyautogui.center(location)
                print(json.dumps({
                    "found": True,
                    "x": center.x,
                    "y": center.y,
                    "left": location.left,
                    "top": location.top,
                    "width": location.width,
                    "height": location.height
                }))
            else:
                print(json.dumps({"found": False}))
        except Exception as e:
            print(json.dumps({"error": str(e), "found": False}))
        return

    if action == "scroll_direction":
        direction = args.get("direction", "down")
        amount = args.get("amount", 3)
        if direction == "up":
            pyautogui.scroll(amount)
        elif direction == "down":
            pyautogui.scroll(-amount)
        elif direction == "left":
            pyautogui.hscroll(-amount)
        elif direction == "right":
            pyautogui.hscroll(amount)
        else:
            print(json.dumps({"ok": False, "error": f"unknown scroll direction: {direction}"}))
            return
        print(json.dumps({"ok": True}))
        return

    if action == "wait":
        time.sleep(float(args.get("seconds", 1)))
        print(json.dumps({"ok": True}))
        return

    if action == "get_all_windows":
        try:
            import pygetwindow as gw
            import platform
            windows = []
            if platform.system() == 'Darwin':
                for title in gw.getAllTitles():
                    if title:
                        windows.append({"title": title, "left": None, "top": None, "width": None, "height": None, "isActive": False, "isMinimized": False, "isMaximized": False})
            else:
                for win in gw.getAllWindows():
                    if win.title:
                        windows.append({
                            "title": win.title,
                            "left": win.left,
                            "top": win.top,
                            "width": win.width,
                            "height": win.height,
                            "isActive": win.isActive,
                            "isMinimized": win.isMinimized,
                            "isMaximized": win.isMaximized
                        })
            print(json.dumps({"windows": windows}))
        except Exception as e:
            print(json.dumps({"error": str(e), "windows": []}))
        return

    if action in {"minimize_window", "maximize_window", "restore_window", "close_window", "move_window", "resize_window"}:
        try:
            import pygetwindow as gw
            title = args.get("title")
            wins = gw.getWindowsWithTitle(title) if title else []
            if not wins:
                print(json.dumps({"ok": False, "found": False, "error": "window not found"}))
                return
            win = wins[0]
            if action == "minimize_window":
                win.minimize()
            elif action == "maximize_window":
                win.maximize()
            elif action == "restore_window":
                win.restore()
            elif action == "close_window":
                win.close()
            elif action == "move_window":
                win.moveTo(args.get("x", 0), args.get("y", 0))
            elif action == "resize_window":
                win.resizeTo(args.get("width", 800), args.get("height", 600))
            print(json.dumps({"ok": True, "found": True}))
        except Exception as e:
            print(json.dumps({"error": str(e), "ok": False}))
        return

    if action == "get_monitors":
        try:
            import screeninfo
            monitors = []
            for m in screeninfo.get_monitors():
                monitors.append({
                    "x": m.x,
                    "y": m.y,
                    "width": m.width,
                    "height": m.height,
                    "is_primary": m.is_primary
                })
            print(json.dumps({"monitors": monitors}))
        except Exception:
            size = pyautogui.size()
            print(json.dumps({"monitors": [{"x": 0, "y": 0, "width": size.width, "height": size.height, "is_primary": True}]}))
        return

    if action == "list_processes":
        try:
            import psutil
            procs = []
            for p in psutil.process_iter(['pid', 'name', 'exe']):
                try:
                    procs.append(p.info)
                except Exception:
                    pass
            print(json.dumps({"processes": procs[:50]}))
        except Exception as e:
            print(json.dumps({"error": str(e), "processes": []}))
        return

    if action == "kill_process":
        # Same guard as desktop_kill_app: pid 0/falsy used to report ok:True
        # without killing anything, and reserved system pids were unprotected.
        try:
            import psutil
            pid = args.get("pid")
            try:
                pid = int(pid)
            except (TypeError, ValueError):
                print(json.dumps({"error": "invalid_pid", "ok": False}))
                return
            if pid <= 0:
                print(json.dumps({"error": "invalid_pid", "ok": False}))
                return
            if pid < 50:
                print(json.dumps({"error": "kill blocked: reserved_system_pid", "ok": False, "pid": pid}))
                return
            try:
                name = psutil.Process(pid).name()
            except Exception:
                name = None
            protected = {"launchd", "WindowServer", "loginwindow"}
            if name in protected:
                print(json.dumps({"error": f"kill blocked: protected_process ({name})", "ok": False, "pid": pid}))
                return
            p = psutil.Process(pid)
            p.terminate()
            print(json.dumps({"ok": True, "pid": pid, "name": name}))
        except Exception as e:
            print(json.dumps({"error": str(e), "ok": False}))
        return

    raise SystemExit(f"unknown action: {action}")


if __name__ == "__main__":
    main()

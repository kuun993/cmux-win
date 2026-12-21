import json
import os
import sys
import urllib.request

from app_paths import DATA_DIR


def base_url():
    port = 18791
    cfg = DATA_DIR / "config.json"
    if cfg.exists():
        try:
            port = int(json.loads(cfg.read_text(encoding="utf-8")).get("port", port))
        except Exception:
            pass
    if os.environ.get("CMUX_WIN_PORT"):
        port = int(os.environ["CMUX_WIN_PORT"])
    return f"http://127.0.0.1:{port}"


def req(method, path, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    r = urllib.request.Request(
        base_url() + path,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(r, timeout=15) as x:
            return json.load(x)
    except urllib.error.HTTPError as exc:
        try:
            message = json.load(exc)["error"]
        except (ValueError, KeyError):
            raise exc
        raise RuntimeError(message) from exc


def usage():
    print("""cmux-win cli <command>

  browser <action> [options]     浏览器自动化，使用 browser --help 查看命令
  status                         服务/远端状态
  doctor                         环境检测与缺失依赖提示
  resources                      服务内存、运行终端和转发数量
  new wsl <发行版> [目录]        在指定发行版中打开工作区
  list                           列出工作区与终端
  profiles [profile_id]          列出服务器，指定 ID 切换默认值
  new ssh [profile_id] [cwd]     打开 SSH 工作区
  new codex [remote_cwd]         新建远程 Codex 工作区
  new shell [目录]               在本机目录中打开工作区
  new cmd <command>              新建自定义命令工作区
  activate <workspace_id>        切换工作区
  tab <workspace_id> <pane_id> <codex|ssh|shell> [remote_cwd]
                                 在面板中添加标签
  split <workspace_id> <pane_id> <row|col> [codex|ssh|shell]
                                 分屏
  new codex、tab 和 split 可附加 --profile ID 指定服务器
  notify <title> [message]       发送一条通知
  send <terminal_id> <text>      向终端发送文本
  read <terminal_id> [tail]      读取终端输出（默认 8192 字节，去 ANSI）
  close <workspace_id>           关闭工作区
""")


def main():
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help", "help"):
        usage()
        return
    if args[:2] == ["--json", "browser"]:
        args = args[1:]
    cmd = args[0]
    try:
        profile = {}
        if cmd in ("new", "tab", "split") and args[1:2] != ["cmd"] and "--profile" in args:
            index = args.index("--profile")
            profile["profile_id"] = args[index + 1]
            del args[index:index + 2]
        if cmd == "profiles":
            if len(args) > 1:
                print(req("POST", "/api/profiles/select", {"profile_id": args[1]})["active_profile"])
            else:
                status = req("GET", "/api/status")
                for p in status["profiles"]:
                    mark = "*" if p["id"] == status["active_profile"] else " "
                    print(mark, p["id"], p["name"], p["ssh_target"] or p["remote_host"])
        elif cmd == "browser":
            import browser_cli
            browser_cli.main(args[1:], base_url())
        elif cmd in ("status", "doctor", "resources"):
            st = req("GET", "/api/" + cmd)
            print(json.dumps(st, ensure_ascii=False, indent=2))
        elif cmd == "list":
            st = req("GET", "/api/state")
            print("active_workspace:", st.get("active_workspace"))
            for ws in st.get("workspaces", []):
                print(f"workspace {ws['id']}  {ws['name']}")
                def walk(node, depth=0):
                    if not node:
                        return
                    if node.get("type") == "leaf":
                        active = node.get("active", 0)
                        for i, tid in enumerate(node.get("tabs", [])):
                            t = st["terminals"].get(tid, {})
                            mark = "*" if i == active else " "
                            print(f"  {'  '*depth}{mark} pane {node['id']}  tab {tid}  {t.get('title','?')}  [{t.get('state','?')}]")
                    else:
                        walk(node.get("a"), depth + 1)
                        walk(node.get("b"), depth + 1)
                walk(ws.get("layout"))
        elif cmd == "new":
            kind = args[1] if len(args) > 1 else "codex"
            body = {"kind": kind, **profile}
            if kind == "wsl":
                if len(args) < 3:
                    raise ValueError("请指定发行版，使用 cmux doctor 查看")
                body = {"kind": "shell", "shell_profile": "wsl", "wsl_distro": args[2]}
                if len(args) > 3:
                    body["local_cwd"] = args[3]
            elif kind == "shell" and len(args) > 2:
                body["local_cwd"] = args[2]
            elif kind == "ssh":
                if not profile and len(args) > 2:
                    body["profile_id"] = args.pop(2)
                if len(args) > 2:
                    body["remote_cwd"] = args[2]
            elif kind == "codex":
                body["remote_cwd"] = args[2] if len(args) > 2 else None
                if not body["remote_cwd"]:
                    body.pop("remote_cwd")
            elif kind == "cmd":
                body = {"kind": "custom", "command": " ".join(args[2:])}
            r = req("POST", "/api/workspaces", body)
            print("workspace", r["workspace"]["id"], "terminal", r["terminal"]["id"])
        elif cmd == "activate":
            req("POST", f"/api/workspaces/{args[1]}/activate", {})
            print("ok")
        elif cmd == "tab":
            wid, pid, kind = args[1], args[2], args[3]
            body = {"pane_id": pid, "kind": kind, **profile}
            if kind in ("codex", "ssh") and len(args) > 4:
                body["remote_cwd"] = args[4]
            r = req("POST", f"/api/workspaces/{wid}/terminals", body)
            print("terminal", r["terminal"]["id"])
        elif cmd == "split":
            wid, pid, direction = args[1], args[2], args[3]
            kind = args[4] if len(args) > 4 else "codex"
            body = {"pane_id": pid, "dir": direction, "kind": kind, **profile}
            r = req("POST", f"/api/workspaces/{wid}/split", body)
            print("terminal", r["terminal"]["id"])
        elif cmd == "notify":
            title = args[1] if len(args) > 1 else "通知"
            message = " ".join(args[2:])
            r = req("POST", "/api/notify", {"title": title, "message": message})
            print("ok", r.get("notification", {}).get("id", ""))
        elif cmd == "send":
            tid = args[1]
            text = " ".join(args[2:])
            if text.endswith("\\r"):
                text = text[:-2] + "\r"
            elif text.endswith("\\n"):
                text = text[:-2] + "\n"
            req("POST", f"/api/terminals/{tid}/input", {"data": text})
            print("ok")
        elif cmd == "read":
            tid = args[1]
            tail = args[2] if len(args) > 2 else "8192"
            r = req("GET", f"/api/terminals/{tid}/output?tail={tail}&strip=1")
            sys.stdout.write(r.get("text", ""))
        elif cmd == "close":
            req("DELETE", f"/api/workspaces/{args[1]}")
            print("ok")
        else:
            print("unknown command:", cmd, file=sys.stderr)
            usage()
            sys.exit(2)
    except Exception as e:
        print("error:", e, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()

"""Command-line entry point for the local Hanlin service."""

import argparse
from pathlib import Path
import sys

from . import __version__
from .mcp import ARGUMENT_SCHEMAS, MCP_PROFILES, TOOL_SPECS, json_text, serve_stdio, service_error, valid_argument
from .service import Service, ServiceError


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise argparse.ArgumentError(None, message)


def _absolute_path(value: str) -> Path:
    path = Path(value)
    if not path.is_absolute():
        raise argparse.ArgumentTypeError("expected an absolute path")
    return path


def _command(commands, name: str, description: str) -> argparse.ArgumentParser:
    command = name.replace("_", "-")
    parser = commands.add_parser(
        command, aliases=[name] if command != name else [], help=description, allow_abbrev=False
    )
    parser.set_defaults(operation=name)
    return parser


def _argument(parser: argparse.ArgumentParser, key: str, *, required: bool = False) -> None:
    schema = ARGUMENT_SCHEMAS[key]
    parser.add_argument(
        "--" + key.replace("_", "-"),
        dest=key,
        required=required,
        type=int if schema["type"] == "integer" else str,
        choices=schema.get("enum"),
    )


def _parse(argv: list[str] | None) -> tuple[dict, dict]:
    parser = _Parser(prog="hanlin_service", allow_abbrev=False)
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    parser.add_argument("--data-root", required=False, type=_absolute_path)
    parser.add_argument("--config", required=False, type=_absolute_path)
    parser.add_argument("--project", metavar="ID")
    commands = parser.add_subparsers(required=True)

    onboard = commands.add_parser(
        "onboarding",
        aliases=["quickstart"],
        help="首次启动零模型优先引导：探测本地 Agent、迁入已有记忆并生成王朝协议 MCP 配置",
        allow_abbrev=False,
    )
    onboard.add_argument("--chatgpt-export", type=_absolute_path, help="可选 ChatGPT 官方导出 zip 绝对路径")
    onboard.add_argument("--workspace", dest="extra_workspaces", action="append", default=[], help="追加授权扫描的工作区绝对路径")
    onboard.add_argument("--memory-file", dest="extra_memory_files", action="append", type=_absolute_path, default=[], help="追加待迁入的本地记忆文件绝对路径")
    onboard.add_argument("--profile", choices=tuple(MCP_PROFILES), default="hanlin-compact", help="生成的王朝协议 MCP 工具裁剪 profile")
    onboard.add_argument("--yes", action="store_true", help="非交互模式，默认确认所有安全候选项")
    onboard.add_argument("--dry-run", action="store_true", help="仅探测并输出计划，不落盘写入或扫描")
    onboard.add_argument("--skip-memory-import", action="store_true", help="跳过本地记忆插件探测与迁入")
    onboard.add_argument("--skip-gateway-probe", action="store_true", help="跳过本机模型网关探测")
    onboard.set_defaults(operation="onboarding")

    connect = commands.add_parser(
        "connect",
        help="探测本机已装 AI 客户端并安全合并注入王朝 v1 MCP 配置（默认预览，写入前自动备份）",
        allow_abbrev=False,
    )
    connect.add_argument("--discover", action="store_true", help="仅列出本机探测到的 MCP 客户端与接入状态")
    connect.add_argument("--target", dest="targets", action="append", default=[], help="目标客户端 ID（可重复指定，如 cursor/codex/claude_code）")
    connect.add_argument("--apply", action="store_true", help="正式写入（未传时默认为 --dry-run 预演）")
    connect.add_argument("--overwrite", action="store_true", help="若客户端已有 wangchao 配置则覆盖更新（仍自动备份）")
    connect.add_argument("--profile", choices=tuple(MCP_PROFILES), default="hanlin-compact", help="注入的 MCP 工具裁剪 profile")
    connect.set_defaults(operation="connect")

    _command(commands, "init", "初始化空数据目录")
    _command(commands, "doctor", "诊断配置和数据目录")
    _command(commands, "status", "查看服务状态")
    scan = _command(commands, "scan", "扫描已授权来源")
    _argument(scan, "provider")
    _argument(scan, "source_id")
    _command(commands, "rebuild_index", "重建索引")
    _command(commands, "backup", "备份到指定路径").add_argument("--path", required=True)
    _command(commands, "restore", "从指定路径恢复").add_argument("--path", required=True)
    revoke = _command(commands, "revoke", "撤销来源或会话授权")
    _argument(revoke, "provider", required=True)
    _argument(revoke, "source_id")
    _argument(revoke, "conversation_id")
    mcp_cmd = _command(commands, "mcp", "在 stdio 提供王朝协议 v1 MCP 服务")
    mcp_mode = mcp_cmd.add_mutually_exclusive_group()
    mcp_mode.add_argument("--allow-refresh", action="store_true")
    mcp_mode.add_argument("--read-only", action="store_true", help="要求严格授权及项目范围，隐藏刷新工具")
    mcp_cmd.add_argument("--allow-propose", action="store_true", help="允许提交候选记忆到隔离待审队列（不自动生效）")
    mcp_cmd.add_argument(
        "--profile",
        choices=tuple(MCP_PROFILES),
        default="full",
        help="王朝协议 v1 工具裁剪 profile（默认 full，可选 hanlin-compact / hanlin-readonly / hanlin-only）",
    )
    schedule = commands.add_parser('schedule', help='周期扫描控制', allow_abbrev=False)
    schedule.add_argument('action', choices=('status', 'once', 'tick', 'pause', 'resume'))
    schedule.add_argument('--interval-minutes', type=int)
    schedule.set_defaults(operation='schedule')

    review = commands.add_parser('review', help='本地人工审阅隔离记忆库', allow_abbrev=False)
    review.add_argument('--library', required=True, type=_absolute_path)
    review.add_argument('--provenance', type=_absolute_path)
    reviews = review.add_subparsers(required=True)
    _command(reviews, 'list', '列出候选').add_argument('--status', default='pending',
        choices=('pending', 'approved', 'rejected', 'invalid', 'archived', 'all'))
    for action in ('show', 'evidence', 'approve', 'reject', 'withdraw', 'history'):
        current = _command(reviews, action, '人工审阅')
        current.add_argument('id', nargs='?' if action == 'history' else None)
        if action in ('approve', 'reject', 'withdraw'):
            current.add_argument('--reviewer', required=True)
            current.add_argument('--reason', required=action != 'approve')
            current.add_argument('--confirm', action='store_true')
    for action, command in reviews.choices.items():
        command.set_defaults(operation='review', review_action=action)

    prop_cmd = commands.add_parser(
        'proposals',
        help='独立版 Pending 待审提案审阅（纯 Python，支持交互式逐条批准/驳回）',
        allow_abbrev=False,
    )
    prop_actions = prop_cmd.add_subparsers(dest='proposal_action', required=True)
    p_list = prop_actions.add_parser('list', help='列出待审或已审提案', allow_abbrev=False)
    p_list.add_argument('--status', default='queued', choices=('queued', 'approved', 'rejected', 'all'))
    p_show = prop_actions.add_parser('show', help='查看单条提案详情与原档证据', allow_abbrev=False)
    p_show.add_argument('proposal_id')
    p_approve = prop_actions.add_parser('approve', help='批准单条提案并写入 memory.json', allow_abbrev=False)
    p_approve.add_argument('proposal_id')
    p_approve.add_argument('--reviewer', required=True)
    p_approve.add_argument('--reason')
    p_approve.add_argument('--confirm', action='store_true')
    p_reject = prop_actions.add_parser('reject', help='驳回单条提案', allow_abbrev=False)
    p_reject.add_argument('proposal_id')
    p_reject.add_argument('--reviewer', required=True)
    p_reject.add_argument('--reason', required=True)
    p_triage = prop_actions.add_parser('triage', help='终端交互式逐条审阅全部 Pending 提案', allow_abbrev=False)
    p_triage.add_argument('--reviewer', required=True)
    p_hist = prop_actions.add_parser('history', help='查看提案审阅审计日志', allow_abbrev=False)
    p_hist.add_argument('proposal_id', nargs='?')
    prop_cmd.set_defaults(operation='proposals')

    summ_cmd = commands.add_parser(
        'summarize',
        help='使用本地网关（Magpie/Ollama）或自定义 OpenAI 兼容 API 总结最近对话经验（仅写 Pending 提案）',
        allow_abbrev=False,
    )
    summ_cmd.add_argument('--limit', type=int, default=5, help='最多扫描最近 N 个会话（默认 5）')
    summ_cmd.add_argument('--base-url', help='显式覆盖 API Base URL')
    summ_cmd.add_argument('--model', help='显式指定模型 ID（默认从网关目录自动发现）')
    summ_cmd.add_argument('--api-key-env', help='存放 API Key 的环境变量名（不落盘明文密钥）')
    summ_cmd.add_argument('--dry-run', action='store_true', help='仅预览待总结会话，不调用模型')
    summ_cmd.set_defaults(operation='summarize')

    sync = commands.add_parser('extract-sync', help='无模型预估与确认后的增量提炼', allow_abbrev=False)
    sync_actions = sync.add_subparsers(dest='sync_action', required=True)
    sync_preview = sync_actions.add_parser('preview', help='增量扫描并冻结零模型费用预估', allow_abbrev=False)
    sync_preview.add_argument('--memory', dest='sync_memory', action='append', type=_absolute_path, default=[])
    sync_preview.add_argument('--output', type=_absolute_path)
    sync_preview.add_argument('--provider', dest='sync_providers', action='append',
                              choices=('dsh', 'antigravity', 'codex', 'chatgpt_official', 'chatgpt_incremental'))
    sync_preview.add_argument('--route-mode', choices=('two_tier', 'three_tier', 'all_simple'), default=None,
                              help='缺省读取 config.extract_routes.mode（默认 two_tier）；显式传参可覆盖为 three_tier 或 all_simple')
    sync_preview.add_argument('--recovery-plan', help='仅重新冻结原计划中水位线尚未覆盖的位置')
    sync_preview.add_argument('--split-window', action='append', default=[], help='细分原计划中的指定失败窗')
    sync_run = sync_actions.add_parser('run', help='仅执行已确认的冻结计划', allow_abbrev=False)
    sync_run.add_argument('--plan', required=True)
    sync_run.add_argument('--confirm', action='store_true')
    sync_run.add_argument('--max-usd', type=float)
    sync_run.add_argument('--max-windows', type=int)
    sync_run.add_argument('--max-consecutive-failures', type=int, default=5)
    sync_run.add_argument('--skip-window', action='append', default=[], help='保留失败窗口及其后续同会话窗口待复核')
    sync_run.add_argument('--initial-failure-streak', type=int, default=0, help='延续上一批结束时的连续失败计数')
    sync_run.add_argument('--library-root', type=_absolute_path)
    sync.set_defaults(operation='extract_sync')

    extract = commands.add_parser('extract', help='准备、执行或复核已授权的提炼实验', allow_abbrev=False)
    stages = extract.add_subparsers(required=True)
    prep = _command(stages, 'prepare', '落盘脱敏窗口和预算预估')
    prep.add_argument('--selection', required=True, type=_absolute_path)
    prep.add_argument('--output', required=True, type=_absolute_path)
    prep.add_argument('--usd', default=.25, type=float)
    prep.add_argument('--tokens', default=2_500_000, type=int)
    prep.set_defaults(operation='experiment_prepare')
    for step in ('smoke','full','compare','status','pending'):
        current = _command(stages,step,'执行或核验固定窗口')
        current.add_argument('--plan',required=True,type=_absolute_path)
        current.set_defaults(operation='experiment_'+step)

    handoff = commands.add_parser('handoff', help='生成、校验和展示驿站交接', allow_abbrev=False)
    stages = handoff.add_subparsers(required=True)
    generate = _command(stages,'generate','使用已计账远程实验生成交接')
    generate.add_argument('--plan',required=True,type=_absolute_path)
    generate.add_argument('--id',choices=('DSH-TO-AG','AG-TO-DSH'),required=True)
    generate.add_argument('--format',choices=('json','markdown','both'),default='both')
    generate.set_defaults(operation='handoff_generate')
    daily = _command(stages, 'run', '生成、校验并导出日常交接包')
    daily.set_defaults(operation='handoff_daily')
    daily.add_argument('--output', required=True, type=_absolute_path)
    daily.add_argument('--id', required=True, choices=('DSH-TO-AG', 'AG-TO-DSH'))
    for key in ('provider','source_id','conversation_id','start'):
        _argument(daily,key,required=True)
    daily.add_argument('--positions', nargs='+', type=int)
    daily.add_argument('--dry-run', action='store_true')
    for step in ('verify','show'):
        current = _command(stages,step,'使用当前授权核对交接包')
        current.add_argument('--pack',required=True,type=_absolute_path)
        current.set_defaults(operation='handoff_'+step)

    for name, (description, required, optional) in TOOL_SPECS.items():
        command = _command(commands, name, description)
        for key in (*required, *optional):
            _argument(command, key, required=key in required)

    values = vars(parser.parse_args(argv))
    options = {key: values.pop(key) for key in ("operation", "data_root", "config", "project")}
    if options["operation"] not in ("onboarding", "proposals", "summarize", "connect"):
        if options["data_root"] is None or options["config"] is None:
            parser.error("the following arguments are required: --data-root, --config")
    else:
        if options["data_root"] is None:
            options["data_root"] = (Path.home() / ".hanlin" / "data").resolve()
        if options["config"] is None:
            options["config"] = (options["data_root"] / "config.json").resolve()
    arguments = {key: value for key, value in values.items() if value is not None}
    for key, value in arguments.items():
        if key in ARGUMENT_SCHEMAS and not valid_argument(key, value):
            parser.error("invalid value for --" + key.replace("_", "-"))
    if options["operation"] == "revoke" and not arguments.keys() & {"source_id", "conversation_id"}:
        parser.error("revoke requires --source-id or --conversation-id")
    return options, arguments


def main(argv: list[str] | None = None) -> int:
    try:
        options, arguments = _parse(argv)
        if options["operation"] == "onboarding":
            from .onboarding import DEFAULT_PROJECT_ID, run_onboarding
            result = run_onboarding(
                data_root=options["data_root"],
                config_path=options["config"],
                project_id=options["project"] or DEFAULT_PROJECT_ID,
                chatgpt_export=arguments.get("chatgpt_export"),
                extra_workspaces=arguments.get("extra_workspaces", []),
                extra_memory_files=arguments.get("extra_memory_files", []),
                profile=arguments.get("profile", "hanlin-compact"),
                yes=arguments.get("yes", False),
                dry_run=arguments.get("dry_run", False),
                skip_memory_import=arguments.get("skip_memory_import", False),
                skip_gateway_probe=arguments.get("skip_gateway_probe", False),
            )
            print(json_text(result, ensure_ascii=False))
            return 0
        if options["operation"] == "connect":
            from .mcp_connect import apply_mcp_connect, discover_mcp_hosts
            from .onboarding import DEFAULT_PROJECT_ID, build_wangchao_mcp_config

            hosts = discover_mcp_hosts()
            if arguments.get("discover") or (not arguments.get("targets") and not arguments.get("apply")):
                print(json_text({"ok": True, "protocol": "wangchao/v1", "hosts": hosts}, ensure_ascii=False))
                return 0
            mcp_cfg = build_wangchao_mcp_config(
                data_root=options["data_root"],
                config_path=options["config"],
                project_id=options["project"] or DEFAULT_PROJECT_ID,
                profile=arguments.get("profile", "hanlin-compact"),
                allow_propose=True,
            )
            target_ids = list(arguments.get("targets") or [])
            if not target_ids:
                target_ids = [h["id"] for h in hosts if h["installed"]]
            result = apply_mcp_connect(
                target_ids=target_ids,
                mcp_server_spec=mcp_cfg["mcpServers"]["wangchao"],
                dry_run=not bool(arguments.get("apply")),
                overwrite_existing=bool(arguments.get("overwrite")),
            )
            print(json_text(result, ensure_ascii=False))
            return 0
        if options["operation"] == "proposals":
            from . import proposals as prop_mod
            admin_service = Service(options["data_root"], options["config"], None, require_strict=False)
            action = arguments["proposal_action"]
            if action == "list":
                result = prop_mod.list_proposals(
                    admin_service,
                    status=arguments.get("status", "queued"),
                    project_id=options["project"],
                )
            elif action == "show":
                result = prop_mod.show_proposal(admin_service, arguments["proposal_id"])
            elif action == "approve":
                result = prop_mod.approve_proposal(
                    admin_service,
                    arguments["proposal_id"],
                    reviewer=arguments["reviewer"],
                    reason=arguments.get("reason"),
                    confirm=arguments.get("confirm", False),
                )
            elif action == "reject":
                result = prop_mod.reject_proposal(
                    admin_service,
                    arguments["proposal_id"],
                    reviewer=arguments["reviewer"],
                    reason=arguments["reason"],
                )
            elif action == "triage":
                result = prop_mod.triage_proposals(
                    admin_service,
                    reviewer=arguments["reviewer"],
                    project_id=options["project"],
                )
            else:
                result = prop_mod.proposal_history(
                    admin_service,
                    proposal_id=arguments.get("proposal_id"),
                )
            print(json_text(result, ensure_ascii=False))
            return 0
        if options["operation"] == "summarize":
            from .llm_client import _load_onboarding_state, summarize_recent_conversations
            from .onboarding import DEFAULT_PROJECT_ID
            state_project = _load_onboarding_state(options["data_root"]).get("project_id")
            project_id = options["project"] or (state_project if isinstance(state_project, str) and state_project else DEFAULT_PROJECT_ID)
            proj_service = Service(options["data_root"], options["config"], project_id, require_strict=False)
            result = summarize_recent_conversations(
                proj_service,
                project_id=project_id,
                limit=arguments.get("limit", 5),
                base_url=arguments.get("base_url"),
                model=arguments.get("model"),
                api_key_env=arguments.get("api_key_env"),
                dry_run=arguments.get("dry_run", False),
            )
            print(json_text(result, ensure_ascii=False))
            return int(not result.get("ok", False))
        read_only = arguments.get('read_only', False)
        service = Service(options["data_root"], options["config"], options["project"], require_strict=read_only,
                          cache_scan_grants=options['operation'] == 'extract_sync' and arguments.get('sync_action') == 'run')
        if options["operation"] == "mcp":
            serve_stdio(service, sys.stdin.buffer, sys.stdout, allow_refresh=arguments['allow_refresh'],
                        read_only=read_only, allow_propose=arguments.get('allow_propose', False),
                        profile=arguments.get('profile', 'full'))
        elif options['operation'] == 'schedule':
            from .periodic import control
            result = control(service, **arguments)
            print(json_text(result))
            return int(result.get('outcome') == 'failed')
        elif options['operation'] == 'extract_sync':
            from . import extract_sync
            if arguments['sync_action'] == 'preview':
                route_mode = arguments.get('route_mode') or extract_sync.configured_route_mode_for_service(service)
                result = extract_sync.preview(service, memory_paths=arguments.get('sync_memory'),
                                              output=arguments.get('output'), providers=arguments.get('sync_providers'),
                                              route_mode=route_mode,
                                              recovery_plan=arguments.get('recovery_plan'),
                                              split_windows=arguments.get('split_window', []))
                print(json_text(result))
            else:
                result = extract_sync.run(service, plan_id=arguments['plan'], confirm=arguments.get('confirm', False),
                                          max_usd=arguments.get('max_usd'), max_windows=arguments.get('max_windows'),
                                          library_root=arguments.get('library_root'),
                                          max_consecutive_failures=arguments.get('max_consecutive_failures', 5),
                                          skip_windows=arguments.get('skip_window', []),
                                          initial_failure_streak=arguments.get('initial_failure_streak', 0))
                print(json_text(result))
                return int(result.get('status') == 'failed')
        elif options['operation'] == 'review':
            from .review import dispatch
            print(json_text(dispatch(service, **arguments)))
        elif options['operation'] == 'handoff_daily':
            from .daily_handoff import run
            print(json_text(run(service, **arguments)))
        elif options['operation'].startswith(('experiment_','handoff_')):
            operation=options['operation']
            if operation in ('handoff_verify','handoff_show'):
                import json
                from .handoff import show, verify
                pack=json.loads(arguments['pack'].read_bytes())
                result=(verify if operation=='handoff_verify' else show)(service,pack)
            else:
                from .experiment import prepare, run
                if operation=='experiment_prepare':
                    result=prepare(service,arguments['selection'],arguments['output'],arguments['usd'],arguments['tokens'])
                elif operation=='handoff_generate':
                    result=run(service,arguments['plan'],'handoff',target=arguments['id'],format=arguments['format'])
                else:
                    result=run(service,arguments['plan'],operation.removeprefix('experiment_'))
            print(json_text(result))
        else:
            result = service.call(options["operation"], arguments)
            print(json_text(result))
            if options["operation"] == "scan" and result["failed"] > 0:
                return 1
    except argparse.ArgumentError as exc:
        print(json_text(service_error("INVALID_ARGUMENT", str(exc))), file=sys.stderr)
        return 2
    except ServiceError as exc:
        print(json_text(service_error(exc.code, exc.message)), file=sys.stderr)
        return 1
    except OSError:
        print(json_text(service_error("IO_ERROR", "Local I/O failed.")), file=sys.stderr)
        return 1
    except (ValueError, KeyError, TypeError):
        print(json_text(service_error('EVIDENCE_INVALID','实验预览、回执或证据无法验证。')),file=sys.stderr)
        return 1
    except Exception:
        print(json_text(service_error("INTERNAL_ERROR", "Internal service error.")), file=sys.stderr)
        return 1
    return 0

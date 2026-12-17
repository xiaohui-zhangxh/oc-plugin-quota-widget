// Desktop Psychoscript GUI for quota-widget. The server part owns quota polling, account
// switching and auto-switch; this half only renders the pill and its popover, and talks to the
// server over the `quota-widget` RPC.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const TITLE = "OpenCode Go 用量";
const POLL_SECONDS = 15;

const HEAD = Object.freeze({ size: 11, weight: "medium", lineHeight: 16, color: "text-weak", noWrap: true });
const SECTION = Object.freeze({ size: 11, weight: "semibold", lineHeight: 16, color: "text-weak", pt: 14, pb: 6 });
const ROW_TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 18, color: "text-base" });
const ROW_DESC = Object.freeze({ size: 11.5, lineHeight: 16, color: "text-weak", pt: 3, wrap: true });
const METER_VALUE = Object.freeze({ size: 13, lineHeight: 18, tabular: true, noWrap: true, textAlign: "end" });
const METER_TIME = Object.freeze({ size: 10, lineHeight: 13, color: "text-weaker", noWrap: true, textAlign: "end" });
const ACCOUNT_NAME = Object.freeze({ size: 13, lineHeight: 18, noWrap: true, truncate: true, grow: 1, minW: 0 });

const DOT = Object.freeze({ w: 8, h: 8, radius: 4, fill: "status-success" });

const left = (meter) => `${Math.max(0, Math.min(100, Math.round(100 - meter.percent)))}%`;

// One spent window blocks the account, so show the smallest window as the usable allowance.
const capacity = (account) => {
    const meters = account && account.meters;
    if (!meters) return undefined;
    return Math.min(
        ...[meters.rolling, meters.weekly, meters.monthly].map((meter) => (meter.limited ? 0 : 100 - meter.percent))
    );
};

const usable = (account) => {
    const value = capacity(account);
    return value !== undefined && value > 0;
};

const clock = (resetsAt) => {
    const minutes = Math.max(0, Math.round((resetsAt - Date.now()) / 60000));
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const rest = Math.round(minutes % 60);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${rest}m`;
    return `${rest}m`;
};

const pad = (value) => (value < 10 ? `0${value}` : `${value}`);

const stamp = (at) => {
    const date = new Date(at);
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

// The monthly window is the account's own cycle; its reset date is the closest thing to an
// expiry date the usage API exposes.
const expiry = (at) => {
    const date = new Date(at);
    const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const year = new Date().getFullYear();
    return date.getFullYear() === year ? day : `${date.getFullYear()}-${day}`;
};

const cleanLabel = (label) => String(label || "").replace(/^OpenCode\s+/, "");

const compareLabels = (a, b) => {
    const x = String(a || "").toLowerCase();
    const y = String(b || "").toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
};

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Popover = ctx.GetService("Popover");

    let accounts = [];
    let auto = true;
    let mode = "auto";
    let threshold = 99;
    let order = [];
    let switches = [];
    let view = "list";
    let busy = null;
    let dragging = null;
    let alive = true;
    let timer = null;
    let saving = Promise.resolve();

    const changed = ctx.CreateSignal();

    const fire = () => changed.Fire();

    async function rpc(method, input) {
        const res = await Server.RpcAsync("quota-widget", method, input || {});
        if (!res || !res.ok) {
            const reason = res && res.error ? res.error : "请求失败";
            throw new Error(typeof reason === "string" ? reason : String(reason));
        }
        const body = res.json;
        if (body && typeof body === "object" && "output" in body) return body.output;
        return body;
    }

    async function load() {
        try {
            const reply = await rpc("accounts", {});
            if (!alive) return;
            accounts = reply && Array.isArray(reply.accounts) ? reply.accounts : [];
            auto = !reply || reply.auto !== false;
            mode = reply && reply.mode === "manual" ? "manual" : "auto";
            threshold = reply && typeof reply.threshold === "number" ? reply.threshold : 99;
            order = reply && Array.isArray(reply.order) ? reply.order : [];
            switches = reply && Array.isArray(reply.switches) ? reply.switches : [];
            fire();
        } catch {
            // keep the last known values; the next poll retries
        }
    }

    // Serialize saves so rapid stepper clicks cannot land out of order.
    function save(patch) {
        saving = saving.then(async () => {
            try {
                await rpc("settings", patch);
            } catch {
                // the next poll restores the server's value
            }
            await load();
        });
        return saving;
    }

    async function toggleAuto(enabled) {
        auto = enabled;
        fire();
        try {
            await rpc("auto", { enabled });
        } catch {
            // the next poll restores the server's value
        }
        await load();
    }

    async function switchTo(id) {
        busy = id;
        accounts = accounts.map((item) => ({ ...item, active: item.id === id }));
        fire();
        try {
            await rpc("activate", { id });
        } catch {
            // a failed switch falls back to the server's view on the next poll
        }
        await load();
        busy = null;
        fire();
    }

    function changeMode(value) {
        const next = value === "manual" ? "manual" : "auto";
        mode = next;
        fire();
        task.spawn(async () => {
            await save({ mode: next });
        });
    }

    function stepThreshold(delta) {
        const next = Math.min(100, Math.max(1, threshold + delta));
        if (next === threshold) return;
        threshold = next;
        fire();
        task.spawn(async () => {
            await save({ threshold: next });
        });
    }

    function displayOrder(list) {
        const known = list
            .filter((item) => order.indexOf(item.id) >= 0)
            .slice()
            .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        const rest = list
            .filter((item) => order.indexOf(item.id) < 0)
            .slice()
            .sort((a, b) => compareLabels(a.label, b.label));
        return known.concat(rest);
    }

    function dropOn(from, target, placement) {
        dragging = null;
        if (!from || from === target) return;
        const ids = displayOrder(accounts).map((item) => item.id);
        const source = ids.indexOf(from);
        if (source < 0) return;
        const moved = ids.splice(source, 1)[0];
        const index = ids.indexOf(target);
        if (index < 0) return;
        // The host reports drop placement relative to the hovered row.
        ids.splice(placement === "before" ? index : index + 1, 0, moved);
        order = ids;
        fire();
        task.spawn(async () => {
            await save({ order: ids });
        });
    }

    function metricCell(meter, error, key) {
        return ui.col({ key, w: 52, minW: 0, align: "end", py: 6, px: 2, gap: 1, help: error || undefined }, [
            ui.text(meter ? left(meter) : "—", { key: "v" }, METER_VALUE),
            ui.text(meter ? clock(meter.resetsAt) : "", { key: "t" }, METER_TIME),
        ]);
    }

    function listView() {
        const rows = [];
        rows.push(
            ui.row({ key: "head", w: "full", gap: 8, justify: "between", align: "end" }, [
                ui.text("账号", { key: "name", w: 104 }, HEAD),
                ui.text("5h", { key: "rolling", w: 52, textAlign: "end" }, HEAD),
                ui.text("周", { key: "weekly", w: 52, textAlign: "end" }, HEAD),
                ui.text("月", { key: "monthly", w: 52, textAlign: "end" }, HEAD),
            ])
        );
        rows.push(ui.box({ key: "head-rule", w: "full", h: 0.5, fill: "border-base" }));

        const list = displayOrder(accounts);
        list.forEach((item, index) => {
            const active = item.active === true;
            const statusText = busy === item.id ? "切换中…" : !item.error && !usable(item) ? "额度已用完" : "";
            const infoChildren = [
                ui.row({ key: "name-row", w: "full", align: "center", gap: 6 }, [
                    active ? ui.box({ key: "dot" }, DOT) : ui.box({ key: "space", w: 8, h: 8 }),
                    ui.text(cleanLabel(item.label), { key: "label" }, ACCOUNT_NAME),
                ]),
            ];
            if (statusText) {
                infoChildren.push(
                    ui.text(statusText, {
                        key: "status",
                        size: 11,
                        lineHeight: 18,
                        noWrap: true,
                        truncate: true,
                        color: !item.error && !usable(item) ? "status-danger" : "text-weaker",
                    })
                );
            }
            const cells = [
                ui.col(
                    {
                        key: `info-${item.id}`,
                        w: 104,
                        minW: 0,
                        gap: 2,
                        py: 6,
                        px: 2,
                        opacity: item.error ? 0.55 : undefined,
                        help: active
                            ? item.label
                            : `切换到 ${item.label}${item.error ? ` · ${item.error}` : ""}`,
                    },
                    infoChildren
                ),
                metricCell(item.meters && item.meters.rolling, item.error, `rolling-${item.id}`),
                metricCell(item.meters && item.meters.weekly, item.error, `weekly-${item.id}`),
                metricCell(item.meters && item.meters.monthly, item.error, `monthly-${item.id}`),
            ];
            rows.push(
                ui.row(
                    {
                        key: `account-${item.id}`,
                        w: "full",
                        gap: 8,
                        justify: "between",
                        align: "start",
                        radius: 4,
                        cursor: active ? "default" : "pointer",
                        hover: active ? undefined : "surface-hover",
                        press: active ? undefined : "surface-press",
                        hoverTransition: "instant",
                        onPress: active
                            ? undefined
                            : () => {
                                  task.spawn(async () => {
                                      await switchTo(item.id);
                                      Popover.Close();
                                  });
                              },
                    },
                    cells
                )
            );
            if (index < list.length - 1) {
                rows.push(ui.box({ key: `rule-${item.id}`, w: "full", h: 0.5, fill: "border-weak" }));
            }
        });

        rows.push(
            ui.row({ key: "foot", w: "full", justify: "between", align: "center", gap: 16, pt: 6 }, [
                ui.text("数字为剩余额度", { key: "note", size: 10, lineHeight: 16, color: "text-weaker", noWrap: true }),
                ui.row({ key: "controls", align: "center", gap: 6 }, [
                    ui.text("自动切换", { key: "auto-label", size: 11, lineHeight: 16, color: "text-weak", noWrap: true }),
                    ui.switch({
                        key: "auto-switch",
                        label: "自动切换",
                        checked: auto,
                        onChange: (event) => {
                            const enabled = event.checked === true;
                            task.spawn(async () => {
                                await toggleAuto(enabled);
                            });
                        },
                    }),
                    ui.iconButton({
                        key: "gear",
                        icon: "settings-gear",
                        label: "设置",
                        help: "设置",
                        variant: "ghost-muted",
                        size: "small",
                        onPress: () => {
                            view = "settings";
                            fire();
                        },
                    }),
                ]),
            ])
        );

        return ui.col({ key: "quota-list", w: "full", pad: 4, gap: 2 }, rows);
    }

    function card(key, children) {
        return ui.frame(
            {
                key,
                w: "full",
                border: "border-weak",
                borderWidth: 0.5,
                radius: 8,
                fill: "surface-1",
            },
            children
        );
    }

    function modeButton(value, label) {
        const selected = mode === value;
        return ui.box(
            {
                key: `mode-${value}`,
                px: 10,
                py: 3,
                radius: 6,
                center: true,
                fill: selected ? "accent" : undefined,
                hover: selected ? undefined : "surface-hover",
                press: selected ? undefined : "surface-press",
                hoverTransition: "instant",
                opacity: selected ? 1 : 0.55,
                onPress: () => changeMode(value),
            },
            [ui.text(label, { size: 11.5, weight: "medium", lineHeight: 18, color: selected ? "text-on-accent" : "text-base", noWrap: true })]
        );
    }

    function settingsView() {
        const children = [];

        children.push(
            ui.row({ key: "header", w: "full", align: "center", gap: 2, pb: 8 }, [
                ui.iconButton({
                    key: "back",
                    icon: "arrow-left",
                    label: "返回",
                    help: "返回",
                    variant: "ghost-muted",
                    size: "small",
                    onPress: () => {
                        view = "list";
                        fire();
                    },
                }),
                ui.text("设置", { key: "title", size: 15, weight: "semibold", lineHeight: 20 }),
            ])
        );
        children.push(ui.box({ key: "header-rule", w: "full", h: 0.5, fill: "border-weak" }));

        if (!auto) {
            children.push(
                ui.box(
                    {
                        key: "warning",
                        w: "full",
                        minH: 28,
                        px: 8,
                        py: 6,
                        mt: 10,
                        radius: 6,
                        fill: "status-warning-bg",
                    },
                    [
                        ui.text("自动切换已关闭，下面的规则不会生效", {
                            size: 11,
                            lineHeight: 16,
                            color: "status-warning",
                            wrap: true,
                        }),
                    ]
                )
            );
        }

        children.push(ui.text("触发阈值", { key: "threshold-section" }, SECTION));
        children.push(
            card("threshold-card", [
                ui.col({ key: "threshold-inner", w: "full", px: 12, py: 10 }, [
                    ui.row({ key: "threshold-row", w: "full", align: "center", justify: "between", gap: 14 }, [
                        ui.text("达到该比例时切换", { key: "label" }, ROW_TITLE),
                        ui.row(
                            {
                                key: "stepper",
                                align: "center",
                                gap: 2,
                                px: 2,
                                py: 1,
                                radius: 7,
                                fill: "surface-3",
                                shrink: false,
                            },
                            [
                                ui.iconButton({
                                    key: "minus",
                                    icon: "minus",
                                    label: "降低阈值",
                                    variant: "ghost",
                                    size: "small",
                                    disabled: threshold <= 1,
                                    onPress: () => stepThreshold(-1),
                                }),
                                ui.text(`${threshold}%`, {
                                    key: "value",
                                    w: 40,
                                    textAlign: "center",
                                    size: 13,
                                    weight: "semibold",
                                    tabular: true,
                                    noWrap: true,
                                }),
                                ui.iconButton({
                                    key: "plus",
                                    icon: "plus",
                                    label: "提高阈值",
                                    variant: "ghost",
                                    size: "small",
                                    disabled: threshold >= 100,
                                    onPress: () => stepThreshold(1),
                                }),
                            ]
                        ),
                    ]),
                    ui.text("任一窗口用到该比例就切换；任一窗口用完则立即切换", { key: "desc" }, ROW_DESC),
                ]),
            ])
        );

        children.push(ui.text("切换规则", { key: "rule-section" }, SECTION));
        children.push(
            card("rule-card", [
                ui.col({ key: "rule-inner", w: "full", px: 12, py: 10 }, [
                    ui.row({ key: "rule-row", w: "full", align: "center", justify: "between", gap: 14 }, [
                        ui.text("切换方式", { key: "label" }, ROW_TITLE),
                        ui.row(
                            {
                                key: "mode",
                                gap: 2,
                                pad: 2,
                                radius: 8,
                                fill: "surface-3",
                                shrink: false,
                            },
                            [modeButton("auto", "自动"), modeButton("manual", "手动")]
                        ),
                    ]),
                    ui.text(
                        mode === "auto"
                            ? "优先使用最快到期、且三个窗口都还有余量的账号。"
                            : "从当前账号往下找第一个可用账号，到底后回到顶部。",
                        { key: "desc", w: "full" },
                        ROW_DESC
                    ),
                ]),
            ])
        );

        if (mode === "manual") {
            children.push(ui.text("切换顺序", { key: "order-section" }, SECTION));
            children.push(
                ui.text("拖动账号调整顺序，切换时从当前账号往下选择，到底后回到顶部。", {
                    key: "order-hint",
                    w: "full",
                    pb: 8,
                    size: 11.5,
                    lineHeight: 16,
                    color: "text-weak",
                    wrap: true,
                })
            );
            const items = displayOrder(accounts);
            const orderRows = [];
            items.forEach((item, index) => {
                const active = item.active === true;
                const left0 = capacity(item);
                const usableNow = usable(item);
                const status = item.error ? item.error : usableNow ? `可用 ${Math.max(0, Math.round(left0 || 0))}%` : "已用完";
                const meta = [
                    ui.text(
                        item.meters ? `${expiry(item.meters.monthly.resetsAt)} 到期` : "到期 —",
                        { key: "expiry", size: 10.5, lineHeight: 14, color: "text-weak", noWrap: true, help: "月额度重置日期" }
                    ),
                    ui.text("·", { key: "sep", size: 10.5, lineHeight: 14, color: "text-weaker", opacity: 0.5, noWrap: true }),
                    ui.text(status, {
                        key: "usable",
                        size: 10.5,
                        lineHeight: 14,
                        noWrap: true,
                        truncate: true,
                        maxW: 120,
                        color: item.error || !usableNow ? "status-danger" : "text-weak",
                        help: item.error || undefined,
                    }),
                ];
                const rowChildren = [
                    ui.icon("chevron-grabber-vertical", { key: "grip", size: 14, color: "icon-weak" }),
                    active ? ui.box({ key: "dot" }, DOT) : ui.box({ key: "space", w: 8, h: 8 }),
                    ui.text(cleanLabel(item.label), { key: "label", size: 12.5, weight: "medium", lineHeight: 16, noWrap: true, truncate: true, grow: 1, minW: 0 }),
                    ui.row({ key: "meta", align: "center", gap: 5, shrink: false }, meta),
                ];
                const row = ui.row(
                    {
                        key: `row-${item.id}`,
                        w: "full",
                        align: "center",
                        gap: 8,
                        minH: 30,
                        py: 5,
                        px: 8,
                        border: "border-weak",
                        borderWidth: 1,
                        radius: 6,
                        fill: "surface-1",
                        opacity: dragging === item.id ? 0.45 : 1,
                        cursor: "grab",
                    },
                    rowChildren
                );
                orderRows.push(
                    ui.dropZone(
                        {
                            key: `zone-${item.id}`,
                            group: "quota-order",
                            w: "full",
                            onDrop: (event) => {
                                dropOn(event.data, item.id, event.placement || "after");
                            },
                        },
                        [
                            ui.dragItem(
                                {
                                    key: `drag-${item.id}`,
                                    group: "quota-order",
                                    data: item.id,
                                    w: "full",
                                    onDragStart: () => {
                                        dragging = item.id;
                                    },
                                    onDragEnd: () => {
                                        dragging = null;
                                        fire();
                                    },
                                },
                                [row]
                            ),
                        ]
                    )
                );
                if (index < items.length - 1) {
                    orderRows.push(ui.box({ key: `order-gap-${item.id}`, w: "full", h: 4 }));
                }
            });
            children.push(ui.col({ key: "order-list", w: "full", gap: 4, maxH: 240, scrollY: true }, orderRows));
        }

        children.push(ui.text("切换记录 · 最近两天", { key: "log-section" }, SECTION));
        const entries = switches.slice().reverse();
        if (entries.length === 0) {
            children.push(
                ui.box(
                    {
                        key: "log-empty",
                        w: "full",
                        minH: 48,
                        center: true,
                        border: "border-weak",
                        borderWidth: 0.5,
                        radius: 8,
                        fill: "surface-1",
                    },
                    [ui.text("最近两天没有切换记录", { size: 11, lineHeight: 16, color: "text-weaker" })]
                )
            );
        } else {
            const logRows = [];
            entries.forEach((entry, index) => {
                logRows.push(
                    ui.col({ key: `log-${index}`, w: "full", px: 12, py: 8, gap: 2 }, [
                        ui.row({ key: "line", w: "full", align: "center", justify: "between", gap: 10 }, [
                            ui.text(`${entry.from} → ${entry.to}`, {
                                key: "route",
                                size: 12,
                                weight: "medium",
                                lineHeight: 16,
                                noWrap: true,
                                truncate: true,
                                grow: 1,
                                minW: 0,
                            }),
                            ui.text(stamp(entry.at), {
                                key: "time",
                                size: 10,
                                lineHeight: 14,
                                color: "text-weaker",
                                noWrap: true,
                                shrink: false,
                            }),
                        ]),
                        ui.text(entry.reason, { key: "reason", size: 11, lineHeight: 16, color: "text-weak", wrap: true }),
                    ])
                );
                if (index < entries.length - 1) {
                    logRows.push(ui.box({ key: `log-rule-${index}`, w: "full", h: 0.5, fill: "border-weak" }));
                }
            });
            children.push(
                ui.frame(
                    {
                        key: "log-card",
                        w: "full",
                        maxH: 170,
                        scrollY: true,
                        border: "border-weak",
                        borderWidth: 0.5,
                        radius: 8,
                        fill: "surface-1",
                    },
                    logRows
                )
            );
        }

        return ui.col({ key: "quota-settings", w: "full", pad: 4, gap: 0 }, children);
    }

    ctx.AddComposerPill({
        id: "quota",
        order: 10,
        show() {
            const list = accounts;
            if (!list.length) return undefined;
            const current = list.find((item) => item.active) || list[0];
            const remaining = capacity(current);
            return {
                label: remaining === undefined ? "用量 —" : `剩余 ${Math.max(0, Math.round(remaining))}%`,
                tone: remaining === undefined ? undefined : remaining < 15 ? "danger" : remaining < 35 ? "warning" : "success",
                title: current ? `${current.label} · ${TITLE}` : TITLE,
            };
        },
        renderMenu(viewApi) {
            return viewApi.Memo("quota-menu", `${changed.Version()}:${view}`, () => {
                return view === "settings" ? settingsView() : listView();
            });
        },
    });

    ctx.Disposing.Connect(() => {
        alive = false;
        if (timer != null) {
            try {
                task.cancel(timer);
            } catch {
                // already settled
            }
            timer = null;
        }
    });

    function schedule() {
        if (!alive) return;
        timer = task.delay(POLL_SECONDS, () => {
            timer = null;
            if (!alive) return;
            schedule();
            task.spawn(async () => {
                await load();
            });
        });
    }

    task.spawn(async () => {
        await load();
    });
    schedule();
});

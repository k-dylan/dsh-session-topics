/*
 * dsh-session-topics — client half.
 *
 * Rendered as a shadow entry (priority -1) of the official `sidebar.workspaces`
 * slot: the official WorkspaceBrowser keeps rendering untouched (search, drag,
 * rename, fork, archive, picker), and ONE read-only 「待办」 group is appended
 * below the workspace/session list. The group lists 待办 sessions directly
 * (each row is a dedicated conversation; the agent creates them with
 * session_todo_create). A per-session header action ("话题") joins/removes
 * the current session.
 */
window.__ModuleLoader__.load({
  id: "dsh-session-topics",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require("react");
    var e = React.createElement;

    /** Locale namespace owned by this plugin. */
    var NS = "sessionTopics";
    /** Cordis service dependencies for the client runner. */
    var inject = ["slots", "locale"];

    /** Shipped WorkspaceBrowser entry handle (captured lazily). */
    var slotService;

    /** Fixed 待办 group label (matches the host). */
    var GROUP_LABEL = "待办";
    /** Removal signal shared with the host. */
    var NONE = "none";
    /** Join-待办 signal shared with the host. */
    var JOIN = "todo";
    /** localStorage key for the 待办 panel fold state. */
    var FOLD_KEY = "dsh.sessionTopics.folded";

    /**
     * Shared topic store (module-level singleton per page): one snapshot for
     * every consumer (待办 panel + session header action), so a click's POST
     * result updates ALL of them in the same render pass. The host poll (one
     * interval, started in apply) only refreshes this store for agent-tool
     * changes.
     */
    var topicData = { snapshot: null, listeners: [] };

    function subscribeTopic(fn) {
      topicData.listeners.push(fn);
      return function () {
        var i = topicData.listeners.indexOf(fn);
        if (i !== -1) topicData.listeners.splice(i, 1);
      };
    }

    function getTopicSnapshot() {
      return topicData.snapshot;
    }

    /** Replace the shared snapshot and notify every consumer. */
    function pushTopic(next) {
      topicData.snapshot = next;
      var listeners = topicData.listeners.slice();
      for (var i = 0; i < listeners.length; i++) listeners[i]();
    }

    /** Fetch { todos } from the host store. */
    function fetchTopics() {
      return fetch("/topics.v1", { cache: "no-store" })
        .then((res) => {
          if (!res.ok) throw new Error("topics load failed");
          return res.json();
        })
        .then(function (data) {
          return { todos: data && data.todos ? data.todos : {} };
        });
    }

    /** POST one assignment; pushes the fresh { todos } into the shared store. */
    function fetchSet(sessionId, topic) {
      return fetch("/topics.v1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, topic }),
      }).then(function (res) {
        if (!res.ok) throw new Error("topics write failed");
        return res.json();
      }).then(function (result) {
        if (result) pushTopic({ todos: result.todos || {} });
        return result;
      });
    }

    /**
     * Shared topic data hook: subscribes to the singleton store. No polling
     * here — apply owns the single interval; `setData` is pushTopic.
     */
    function useTopicData() {
      var data = React.useSyncExternalStore(subscribeTopic, getTopicSnapshot);
      return { data: data, setData: pushTopic };
    }

    /** Find the official (priority 0) WorkspaceBrowser entry. */
    function pickShipped() {
      if (!slotService) return undefined;
      var entries = slotService.entries("sidebar.workspaces") || [];
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (
          typeof entry.component === "function" &&
          ((entry.options && entry.options.priority) || 0) === 0
        ) {
          return entry;
        }
      }
      return undefined;
    }

    /**
     * Mini single-slot outlet for slots declared by the SHIPPED entry (which a
     * shadow entry must not redeclare): renders the winning occupant with its
     * own inject face plus the owner share, and re-renders on slot changes.
     * The current occupants of the directory-flow holes are renderless native
     * flows (inject only), so this approximation is complete for them.
     */
    function MiniOutlet(props) {
      React.useSyncExternalStore(
        function (fn) {
          return slotService.subscribe(props.slotKey, fn);
        },
        function () {
          return slotService.getVersion(props.slotKey);
        }
      );
      var entries = slotService.entriesOfSlot(props.slotKey) || [];
      var entry = entries[0];
      if (!entry) return null;
      var childProps = {};
      if (typeof entry.inject === "function") {
        var face = entry.inject();
        for (var key in face) {
          if (
            Object.prototype.hasOwnProperty.call(face, key) &&
            key !== "hooks"
          ) {
            childProps[key] = face[key];
          }
        }
      }
      return e(
        entry.component,
        Object.assign({}, childProps, props.ownerProps || {})
      );
    }

    /**
     * Shadow region: forwards everything to the official browser and appends
     * the read-only 待办 group when the sidebar is wide. The official browser
     * also receives a working `renderSlot` (its own children declaration is
     * not re-issued by the shadow — declared-once rule).
     */
    function WorkspaceBrowserWithTopics(props) {
      var shipped = React.useState(function () {
        return pickShipped();
      });
      React.useEffect(
        function () {
          if (!slotService) return undefined;
          var update = function () {
            shipped[1](pickShipped());
          };
          var unsub = slotService.subscribe("sidebar.workspaces", update);
          return unsub;
        },
        []
      );
      var renderSlot = React.useMemo(
        function () {
          return function (key, ownerProps) {
            return e(MiniOutlet, { slotKey: key, ownerProps: ownerProps });
          };
        },
        []
      );
      var entry = shipped[0];
      if (!entry) return null;
      var forwarded = Object.assign({}, props, { renderSlot: renderSlot });
      return e(
        "div",
        { className: "dst-shell" },
        e(entry.component, forwarded),
        e(TopicPanel, props)
      );
    }

    /**
     * Visible 待办 sessions, newest first. Blank sessions are KEPT: todo
     * sessions are created brand-new (session_todo_create) and must be listed
     * even before their first conversation turn.
     */
    function deriveTodo(data, list, archived) {
      if (!data) return [];
      var archivedSet = new Set(archived || []);
      var todos = data.todos || {};
      var ids = list.ids || [];
      var out = [];
      for (var i = 0; i < ids.length; i++) {
        var id = ids[i];
        if (!Object.prototype.hasOwnProperty.call(todos, id)) continue;
        var summary = list.byId[id];
        if (summary === undefined) continue;
        if (summary.origin === "subagent") continue;
        if (archivedSet.has(id)) continue;
        out.push(summary);
      }
      out.sort(function (a, b) {
        return b.updatedAt - a.updatedAt;
      });
      return out;
    }

    /** Read-only 「待办」 group rendered below the workspace/session list. */
    function TopicPanel(props) {
      var topicState = useTopicData();
      var data = topicState.data;
      var list = props.useSessions(function (s) {
        return s;
      });
      var archived = props.useWorkspaces(function (s) {
        return s.archivedSessionIds;
      });
      var rows = React.useMemo(
        function () {
          return deriveTodo(data, list, archived);
        },
        [data, list, archived]
      );
      var foldState = React.useState(function () {
        try {
          return localStorage.getItem(FOLD_KEY) === "1";
        } catch {
          return false;
        }
      });
      var folded = foldState[0];
      var setFolded = foldState[1];
      var toggleFold = function () {
        setFolded(function (current) {
          var next = !current;
          try {
            localStorage.setItem(FOLD_KEY, next ? "1" : "0");
          } catch {}
          return next;
        });
      };
      if (!props.wide) return null;
      return e(
        "section",
        { className: "dst-panel", "aria-label": GROUP_LABEL },
        e(
          "button",
          {
            type: "button",
            className: "dst-panel-header",
            "aria-expanded": String(!folded),
            onClick: toggleFold,
          },
          e(
            "span",
            {
              className:
                "dst-panel-chevron" +
                (folded ? " dst-panel-chevron-closed" : ""),
            },
            "▶"
          ),
          e("span", { className: "dst-panel-title" }, GROUP_LABEL),
          e("span", { className: "dst-panel-count" }, String(rows.length))
        ),
        folded
          ? null
          : rows.length === 0
            ? e("div", { className: "dst-panel-empty" }, "暂无待办会话")
            : e(
                "div",
                { className: "dst-panel-list", role: "list" },
                rows.map(function (row) {
                  return e(
                    "button",
                    {
                      key: row.id,
                      type: "button",
                      role: "listitem",
                      className: "dst-row",
                      onClick: function () {
                        props.open(row.id);
                      },
                      title: row.displayTitle,
                    },
                    e("span", { className: "dst-row-title" }, row.displayTitle),
                    row.running
                      ? e("span", {
                          className: "dst-row-dot dst-row-dot-running",
                        })
                      : row.pendingInteraction !== undefined
                        ? e("span", {
                            className: "dst-row-dot dst-row-dot-waiting",
                          })
                        : null
                  );
                })
              )
      );
    }

    /**
     * Session header action: one contextual button. Not in 待办 → 加入待办;
     * in 待办 → 移出待办.
     */
    function HeaderAction(props) {
      var sessionId = props.sessionId;
      var topicState = useTopicData();
      var data = topicState.data;
      var inTodo =
        data &&
        data.todos &&
        Object.prototype.hasOwnProperty.call(data.todos, sessionId);
      var apply = function (topic) {
        fetchSet(sessionId, topic).catch(function () {});
      };
      var label = inTodo ? "移出待办" : "加入待办";
      return e(
        "button",
        {
          type: "button",
          className:
            "dst-action-button" + (inTodo ? " dst-action-button-active" : ""),
          title: label,
          onClick: function () {
            apply(inTodo ? NONE : JOIN);
          },
        },
        e("span", null, label)
      );
    }

    /** Package stylesheet, removed on unload. */
    var STYLES =
      ".dst-shell{display:flex;flex-direction:column;height:100%;min-height:0}" +
      ".dst-shell>*:first-child{flex:1 1 auto;min-height:0}" +
      ".dst-panel{flex:none;max-height:38%;min-height:72px;display:flex;flex-direction:column;border-top:1px solid var(--dsw-alias-border-l2,#3a3a3a);background:var(--dsw-alias-bg-secondary,transparent)}" +
      ".dst-panel-folded{min-height:0}" +
      ".dst-panel-header{display:flex;align-items:center;gap:8px;flex:none;width:100%;box-sizing:border-box;padding:8px 12px 4px;border:none;background:transparent;cursor:pointer;text-align:left;color:var(--dsw-alias-label-primary,#e8e8e8);font-size:13px;line-height:18px;font-weight:600}" +
      ".dst-panel-header:hover{color:var(--dsw-alias-state-business-primary,#4da3ff)}" +
      ".dst-panel-chevron{flex:none;font-size:10px;line-height:14px;transition:transform .15s var(--ds-ease-in-out,none);transform:rotate(90deg)}" +
      ".dst-panel-chevron-closed{transform:none}" +
      ".dst-panel-title{flex:0 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}" +
      ".dst-panel-count{font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,#8a8a8a);font-weight:400;flex:none}" +
      ".dst-panel-empty{padding:2px 12px 10px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}" +
      ".dst-panel-list{flex:1 1 auto;min-height:0;overflow-y:auto;padding:0 6px 8px}" +
      ".dst-row{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;cursor:pointer;text-align:left;padding:0 8px;height:30px;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#e8e8e8);font-size:13px;line-height:18px}" +
      ".dst-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}" +
      ".dst-row-title{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}" +
      ".dst-row-dot{flex:none;width:8px;height:8px;border-radius:50%}" +
      ".dst-row-dot-running{background:var(--dsw-alias-state-business-primary,#4da3ff)}" +
      ".dst-row-dot-waiting{background:var(--dsw-alias-state-warning-primary,#f5a623)}" +
      ".dst-action{display:inline-flex;align-items:center;gap:2px}" +
      ".dst-action-button{display:inline-flex;align-items:center;gap:4px;max-width:160px;box-sizing:border-box;height:26px;padding:0 8px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#b0b0b0);font-size:12px;line-height:16px;cursor:pointer;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}" +
      ".dst-action-button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#e8e8e8)}" +
      ".dst-action-button-active{color:var(--dsw-alias-state-business-primary,#4da3ff)}";

    /**
     * Client plugin body: shadow the workspace browser, append the 待办 group,
     * and contribute the per-session header action.
     */
    function apply(ctx) {
      slotService = ctx.get("slots") || undefined;
      if (slotService === undefined) return;

      /** One initial snapshot; afterwards every change arrives via SSE. */
      fetchTopics()
        .then(function (next) {
          pushTopic(next);
        })
        .catch(function () {});
      /** Server push: host broadcasts on every mutation (button or agent tool). */
      ctx.effect(
        function () {
          var es = new EventSource("/topics.v1/events");
          var onTopics = function (event) {
            try {
              var data = JSON.parse(event.data);
              pushTopic({ todos: data.todos || {} });
            } catch {}
          };
          es.addEventListener("topics", onTopics);
          return function () {
            es.removeEventListener("topics", onTopics);
            es.close();
          };
        },
        "dsh-session-topics: sse subscription"
      );

      ctx.effect(
        function () {
          var tag = document.createElement("style");
          tag.setAttribute("data-plugin", "dsh-session-topics");
          tag.setAttribute("data-plugin-css", "dsh-session-topics");
          tag.textContent = STYLES;
          document.head.appendChild(tag);
          return function () {
            tag.remove();
          };
        },
        "dsh-session-topics: styles"
      );

      ctx.effect(
        function () {
          return ctx.locale.register(NS, { zh: zh, en: en });
        },
        "dsh-session-topics: dictionaries"
      );

      /** Register the shadow entry exactly once (owned by this fiber). */
      var registered = false;
      var registerShadow = function () {
        if (registered) return;
        var shipped = pickShipped();
        if (shipped === undefined) return;
        var registration = { name: "sidebar.workspaces", priority: -1 };
        if (shipped.store !== undefined) registration.store = shipped.store;
        if (typeof shipped.inject === "function")
          registration.inject = shipped.inject;
        if (shipped.locale !== undefined) registration.locale = shipped.locale;
        else registration.locale = NS;
        slotService.register(registration, WorkspaceBrowserWithTopics);
        registered = true;
      };
      registerShadow();
      if (!registered) {
        var unsub = slotService.subscribe("sidebar.workspaces", function () {
          ctx.effect(registerShadow, "dsh-session-topics: shadow register");
        });
        ctx.effect(function () {
          return unsub;
        }, "dsh-session-topics: shadow subscription");
      }

      ctx.effect(
        function () {
          return slotService.inject(
            "conversation.session.header.actions",
            function () {
              return slotService.register(
                {
                  name: "conversation.session.header.actions",
                  id: "session-topics",
                  order: 10,
                  locale: NS,
                },
                HeaderAction
              );
            }
          );
        },
        "dsh-session-topics: header action"
      );
    }

    /** zh dictionary (source-of-truth key set). */
    var zh = {
      "topic.todo": "待办",
      "topic.join": "加入待办",
      "topic.leave": "移出待办",
      "topic.empty": "暂无待办会话",
    };
    /** en dictionary, checked complete against the zh key set. */
    var en = {
      "topic.todo": "Todo",
      "topic.join": "Add to Todo",
      "topic.leave": "Remove from Todo",
      "topic.empty": "No todo sessions",
    };

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});

//# sourceMappingURL=client.js.map

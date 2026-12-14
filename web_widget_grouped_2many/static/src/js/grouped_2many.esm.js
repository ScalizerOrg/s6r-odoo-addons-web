/*
 * Copyright 2026 Scalizer (<https://www.scalizer.fr>)
 * License LGPL-3.0 or later (https://www.gnu.org/licenses/lgpl-3.0.html).
 */

import { X2ManyField, x2ManyField } from "@web/views/fields/x2many/x2many_field";
import { useChildSubEnv, useState } from "@odoo/owl";
import { FormController } from "@web/views/form/form_controller";
import { ListRenderer } from "@web/views/list/list_renderer";
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { registry } from "@web/core/registry";
import { useService } from "@web/core/utils/hooks";
import { useSetupAction } from "@web/search/action_hook";

/** Records shown per group page before its own pager takes over, matching
 * a classic list view's own default page size. Not read from the field's
 * `limit` config: that value gets mutated by the forced full load below
 * (see `setup`) and by every pager click after it, so it cannot be trusted
 * to still mean "page size" once the widget is in use. */
const DEFAULT_GROUP_PAGE_SIZE = 80;

/** Groups shown at once before their own pager takes over, same idea as a
 * classic list view's ``groups_limit``: there is no server-side count to
 * cap this at a fetch level, so it is enforced by slicing the client-built
 * group list instead. */
const DEFAULT_GROUPS_PAGE_SIZE = 80;

/**
 * Keep the fold state of the grouped x2many lists in the form controller's
 * local state, the same way the active notebook pages are kept, so that it is
 * restored when coming back to the form (e.g. through the breadcrumbs after
 * opening a row in its form view). It lives as long as the controller does.
 */
patch(FormController.prototype, {
    setup() {
        super.setup(...arguments);
        const groupedX2ManyFolded = { ...this.props.state?.groupedX2ManyFolded };
        useChildSubEnv({ groupedX2ManyFolded });
        useSetupAction({
            getLocalState: () => ({ groupedX2ManyFolded }),
        });
    },
});

/**
 * List renderer that displays the already-loaded x2many records grouped
 * client-side by a single field, without any server ``read_group`` call.
 *
 * It only overrides the rows template: each line is still rendered through the
 * standard ``recordRowTemplate``, so inline editing, widgets, optional fields
 * and active actions behave exactly like the native x2many list.
 */
export class GroupedListRenderer extends ListRenderer {
    static props = [
        ...ListRenderer.props,
        "groupBy?",
        "groupOrder?",
        "foldKey?",
        "registerDisplayedResIds?",
    ];
    static rowsTemplate = "web_widget_grouped_2many.GroupedRows";

    setup() {
        super.setup();
        // Client-side fold state, keyed by the group value. A key absent from
        // this object means its group is folded (see isFolded): groups start
        // collapsed, same as a classic server-grouped list view.
        // Stored in the form controller's local state when there is one.
        const store = this.env.groupedX2ManyFolded;
        if (store && this.props.foldKey) {
            store[this.props.foldKey] ||= {};
            this.folded = useState(store[this.props.foldKey]);
        } else {
            this.folded = useState({});
        }
        this.orm = useService("orm");
        // Cache of {group_id: order_value} fetched from the comodel, with a
        // signature of the id-set it was built for (refetch guard).
        this.groupOrder = useState({ map: {}, sig: "" });
        this._fetchingSig = null;
        // Per-group pagination, keyed by group key: {offset}. Paging a group
        // is a plain slice once every record is loaded (see below), never a
        // new fetch. Not persisted across navigation: a group reopens on its
        // first page, same as it reopens folded.
        this.groupPaging = useState({});
        // Pagination of the groups themselves (how many category headers are
        // shown at once), independent of the pagination within each group.
        this.groupsPaging = useState({ offset: 0 });
        // Grouping only ever sees the records already loaded into
        // `list.records`, which by default is just the field's own first
        // page. Force the rest to load once so every group gets its real
        // record count and content, not just whatever fit on that page.
        // `list.limit` is not a safe read afterward (loading mutates it to
        // match whatever was just fetched), which is why the group page
        // size below is a plain constant, not derived from it.
        if (this.props.list.records.length < this.props.list.count) {
            this.props.list.load({ limit: this.props.list.count, offset: 0 });
        }
        if (this.props.registerDisplayedResIds) {
            this.props.registerDisplayedResIds(() => this.displayedResIds);
        }
    }

    /**
     * Ids of the saved records, in the order they are displayed, skipping the
     * records of folded groups and of groups not on the current groups page.
     *
     * :return: the displayed record ids.
     * :rtype: Array
     */
    get displayedResIds() {
        return this.displayedGroups
            .filter((group) => !this.isFolded(group.key))
            .flatMap((group) => group.records.map((record) => record.resId))
            .filter(Boolean);
    }

    /**
     * Name of the field used to group the records.
     *
     * :return: the group-by field name, or an empty string when not configured.
     * :rtype: str
     */
    get groupByField() {
        return this.props.groupBy || "";
    }

    /**
     * Name of the comodel field used to order the groups (``group_order``
     * option). Only relevant when the group-by field is a many2one.
     *
     * :return: the order field name, or an empty string when not configured.
     * :rtype: str
     */
    get groupOrderField() {
        return this.props.groupOrder || "";
    }

    /**
     * Comodel (relation) of the group-by field, when it is relational.
     *
     * :return: the comodel name, or a falsy value for non-relational fields.
     * :rtype: str
     */
    get groupByRelation() {
        const def = this.props.list.fields[this.groupByField];
        return def && def.relation;
    }

    /**
     * Build the client-side groups from the records currently in the list.
     *
     * Each group exposes a stable ``key`` (used for folding and as ``t-key``),
     * a human-readable ``name`` and the list of records it contains. Order of
     * first appearance is preserved.
     *
     * :return: the ordered list of groups.
     * :rtype: Array
     */
    get groupedList() {
        const field = this.groupByField;
        const grouped = {};
        for (const record of this.props.list.records) {
            const raw = field ? record.data[field] : false;
            let key = false;
            let name = _t("None");
            if (Array.isArray(raw)) {
                // Many2one: [id, display_name]
                key = raw[0];
                name = raw[1] || name;
            } else if (raw !== false && raw !== undefined && raw !== "") {
                // Selection / char / number / boolean ...
                key = raw;
                name = String(raw);
            }
            if (!grouped[key]) {
                grouped[key] = { key, name, records: [] };
            }
            grouped[key].records.push(record);
        }
        const groups = Object.values(grouped);

        if (this.groupOrderField && this.groupByRelation) {
            this._ensureGroupOrder(groups);
            const map = this.groupOrder.map;
            const rank = (g) =>
                g.key === false || !(g.key in map) ? Infinity : map[g.key];
            return groups.slice().sort((a, b) => {
                const va = rank(a);
                const vb = rank(b);
                if (va < vb) {
                    return -1;
                }
                if (va > vb) {
                    return 1;
                }
                return 0;
            });
        }

        return groups;
    }

    /**
     * Groups restricted to the current groups page: the ones actually
     * rendered. A group beyond this page is not in the DOM at all, same as
     * a folded group has no record rows.
     *
     * :return: the groups to display.
     * :rtype: Array
     */
    get displayedGroups() {
        const offset = this.groupsPaging.offset;
        return this.groupedList.slice(offset, offset + DEFAULT_GROUPS_PAGE_SIZE);
    }

    /**
     * Whether the groups themselves need a pager: there are more distinct
     * groups than fit on a single groups page.
     *
     * :rtype: Boolean
     */
    get showGroupsPager() {
        return this.groupedList.length > DEFAULT_GROUPS_PAGE_SIZE;
    }

    /**
     * Props for the standard :class:`Pager` paginating the groups
     * themselves, shown above them when there are more groups than fit on
     * one page.
     *
     * :return: the pager props.
     * :rtype: Object
     */
    get groupsPagerProps() {
        return {
            offset: this.groupsPaging.offset,
            limit: DEFAULT_GROUPS_PAGE_SIZE,
            total: this.groupedList.length,
            onUpdate: ({ offset }) => {
                this.groupsPaging.offset = offset;
            },
            withAccessKey: false,
        };
    }

    /**
     * Fetch (once per id-set) the ``group_order`` field on the comodel for the
     * given groups and store it in :attr:`groupOrder`. Guarded so it triggers a
     * single re-render and never loops.
     *
     * :param groups: the groups built by :meth:`groupedList`.
     */
    _ensureGroupOrder(groups) {
        const ids = groups
            .map((g) => g.key)
            .filter((k) => typeof k === "number");
        const sig = ids.join(",");
        if (sig === this.groupOrder.sig || sig === this._fetchingSig) {
            return;
        }
        this._fetchingSig = sig;
        this.orm
            .read(this.groupByRelation, ids, [this.groupOrderField])
            .then((records) => {
                const map = {};
                for (const record of records) {
                    map[record.id] = record[this.groupOrderField];
                }
                this.groupOrder.map = map;
                this.groupOrder.sig = sig;
                this._fetchingSig = null;
            });
    }

    /**
     * Whether a group is currently folded. Groups start folded (collapsed),
     * same as a classic server-grouped list view (e.g. Contacts): only their
     * header and record count are shown until the user expands them.
     *
     * :param key: the group key as exposed by :meth:`groupedList`.
     * :return: whether the group is folded.
     * :rtype: Boolean
     */
    isFolded(key) {
        return this.folded[key] ?? true;
    }

    /**
     * Toggle the folded state of a group.
     *
     * :param key: the group key as exposed by :meth:`groupedList`.
     */
    toggleGroup(key) {
        this.folded[key] = !this.isFolded(key);
    }

    /**
     * Number of records to display per group page, before its own pager
     * lets the user browse the rest, same as a classic (server-grouped)
     * list view.
     *
     * :return: the page size.
     * :rtype: Number
     */
    get groupPageSize() {
        return DEFAULT_GROUP_PAGE_SIZE;
    }

    /**
     * Current pager offset of a group.
     *
     * :param group: a group built by :meth:`groupedList`.
     * :return: the offset, 0 for a group not yet paginated.
     * :rtype: Number
     */
    getGroupOffset(group) {
        return this.groupPaging[group.key]?.offset || 0;
    }

    /**
     * Records of a group restricted to its current page.
     *
     * :param group: a group built by :meth:`groupedList`.
     * :return: the records to display for that page.
     * :rtype: Array
     */
    getGroupRecords(group) {
        const offset = this.getGroupOffset(group);
        return group.records.slice(offset, offset + this.groupPageSize);
    }

    /**
     * Whether a group needs its own pager: unfolded, and holding more
     * records than fit on a single page.
     *
     * :param group: a group built by :meth:`groupedList`.
     * :rtype: Boolean
     */
    showGroupPager(group) {
        return !this.isFolded(group.key) && group.records.length > this.groupPageSize;
    }

    /**
     * Props for the standard :class:`Pager` shown under a group's header,
     * the same component (and look) a classic grouped list view uses.
     *
     * :param group: a group built by :meth:`groupedList`.
     * :return: the pager props.
     * :rtype: Object
     */
    getGroupPagerProps(group) {
        return {
            offset: this.getGroupOffset(group),
            limit: this.groupPageSize,
            total: group.records.length,
            onUpdate: ({ offset }) => {
                this.groupPaging[group.key] = { offset };
            },
            withAccessKey: false,
        };
    }
}

/**
 * X2many field that renders its list grouped client-side.
 *
 * It is a thin wrapper around the standard :class:`X2ManyField`: it only swaps
 * the list renderer and forwards the ``group_by`` option to it. Everything else
 * (command protocol, onchange propagation, atomic save, active actions) is
 * inherited unchanged.
 */
export class GroupedX2ManyField extends X2ManyField {
    static components = {
        ...X2ManyField.components,
        ListRenderer: GroupedListRenderer,
    };

    setup() {
        super.setup();
        // Replaced by the renderer's getter once it is set up.
        this.getDisplayedResIds = () => this.list.resIds;
    }

    /**
     * Forward the ``group_by`` option (carried by ``crudOptions``) to the
     * renderer, on top of the standard renderer props.
     *
     * :return: the props passed to the list renderer.
     * :rtype: Object
     */
    get rendererProps() {
        const props = super.rendererProps;
        const opts = this.props.crudOptions || {};
        props.groupBy = opts.group_by;
        props.groupOrder = opts.group_order;
        props.foldKey = `${this.props.record.resModel},${this.props.name}`;
        props.registerDisplayedResIds = (getter) => {
            this.getDisplayedResIds = getter;
        };
        return props;
    }

    /**
     * Same as the standard implementation, but the form view pager follows the
     * displayed rows: grouped order, without the records of folded groups.
     *
     * :param record: the record to open.
     */
    async switchToForm(record) {
        await this.props.record.save();
        this.action.doAction(
            {
                type: "ir.actions.act_window",
                views: [[false, "form"]],
                res_id: record.resId,
                res_model: this.list.resModel,
                context: this.props.context,
            },
            {
                props: { resIds: this.getDisplayedResIds() },
            }
        );
    }
}

export const groupedX2ManyField = {
    ...x2ManyField,
    component: GroupedX2ManyField,
    /**
     * Add the group-by field to the subview, as a visible field, so that its
     * ``display_name`` is part of the ``web_read`` specification even when the
     * column is ``column_invisible`` (the invisible modifiers are AND-combined
     * when merged). The ``type`` is only a placeholder: the comodel's real field
     * definition takes precedence when the specification is built.
     *
     * :param fieldInfo: the parsed field node, carrying the widget options.
     * :return: the fields to add to the subview.
     * :rtype: Array
     */
    relatedFields: ({ options }) =>
        options.group_by ? [{ name: options.group_by, type: "many2one" }] : [],
    supportedOptions: [
        ...(x2ManyField.supportedOptions || []),
        {
            label: _t("Group by"),
            name: "group_by",
            type: "string",
        },
        {
            label: _t("Group order field"),
            name: "group_order",
            type: "string",
        },
    ],
};

registry.category("fields").add("grouped_x2many", groupedX2ManyField);

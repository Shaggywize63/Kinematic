/**
 * CRM dashboard layout — per-user widget grid persistence.
 *
 * Pages tracked:
 *   - 'analytics': the customizable Lead Analytics page
 *   - 'overview':  the CRM Overview where users pin widgets they want at
 *                  the top of their landing screen.
 *   - 'home':      the main CRM Home (mission control) — same pin
 *                  mechanism as 'overview', a separate pinned set.
 *   - 'ffm':       the Field Force analytics grid. The one page a client
 *                  without the `crm` module can reach (middleware/crmGate.ts).
 *
 * Storage shape (jsonb column `config`):
 * {
 *   widgets: [{ id, widget_type, chart_type, config }],
 *   layouts: { lg: [{i,x,y,w,h}], md: [...], sm: [...] }
 * }
 *
 * Requires the crm_dashboard_layouts table (applied via Supabase migration
 * add_crm_dashboard_layouts).
 */
import { supabaseAdmin } from '../../lib/supabase';
import { AppError } from '../../utils';

export type LayoutPage = 'analytics' | 'overview' | 'ffm' | 'home';

export interface WidgetInstance {
  id: string;
  widget_type: string;
  chart_type: string;
  config?: Record<string, unknown>;
}

export interface GridItem { i: string; x: number; y: number; w: number; h: number; minW?: number; minH?: number }
export interface DashboardConfig {
  widgets: WidgetInstance[];
  layouts: { lg?: GridItem[]; md?: GridItem[]; sm?: GridItem[] };
}

/** A stored layout, plus whether this user has ever saved one for the page. */
export interface DashboardLayoutState extends DashboardConfig { saved: boolean }

/**
 * The layout and whether a row exists for it. `saved: false` means the user has never saved this page
 * (so a caller may show its own starter layout); `saved: true` with no widgets means they removed them.
 */
export async function getLayoutState(user_id: string, org_id: string, page: LayoutPage): Promise<DashboardLayoutState> {
  const { data, error } = await supabaseAdmin
    .from('crm_dashboard_layouts')
    .select('config')
    .eq('user_id', user_id)
    .eq('org_id', org_id)
    .eq('page', page)
    .maybeSingle();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  // A fresh empty config per call, never a shared constant: pinWidget / removeWidget edit what this
  // returns in place, and a shared default once carried one user's first pin into every other user's
  // unsaved layout until the process restarted.
  const cfg = (data?.config as Partial<DashboardConfig> | null) ?? {};
  return {
    widgets: Array.isArray(cfg.widgets) ? cfg.widgets : [],
    layouts: typeof cfg.layouts === 'object' && cfg.layouts ? cfg.layouts : {},
    saved: !!data,
  };
}

export async function getLayout(user_id: string, org_id: string, page: LayoutPage): Promise<DashboardConfig> {
  const { widgets, layouts } = await getLayoutState(user_id, org_id, page);
  return { widgets, layouts };
}

export async function saveLayout(
  user_id: string,
  org_id: string,
  client_id: string | null,
  page: LayoutPage,
  config: DashboardConfig,
): Promise<DashboardConfig> {
  const clean: DashboardConfig = {
    widgets: (config.widgets ?? []).map(w => ({
      id: String(w.id),
      widget_type: String(w.widget_type),
      chart_type: String(w.chart_type ?? 'bar'),
      config: typeof w.config === 'object' && w.config != null ? w.config : {},
    })),
    layouts: {
      lg: Array.isArray(config.layouts?.lg) ? config.layouts!.lg : undefined,
      md: Array.isArray(config.layouts?.md) ? config.layouts!.md : undefined,
      sm: Array.isArray(config.layouts?.sm) ? config.layouts!.sm : undefined,
    },
  };

  const row = {
    user_id,
    org_id,
    client_id,
    page,
    config: clean,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabaseAdmin
    .from('crm_dashboard_layouts')
    .upsert(row, { onConflict: 'user_id,org_id,page' });
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  return clean;
}

/** Pin a widget to a page's pinned set — used by "Pin to CRM Overview" / "Pin to CRM Home" on each analytics tile. */
export async function pinWidget(
  user_id: string,
  org_id: string,
  client_id: string | null,
  page: LayoutPage,
  widget: WidgetInstance,
): Promise<DashboardConfig> {
  const current = await getLayout(user_id, org_id, page);

  const existingIdx = current.widgets.findIndex(w => w.widget_type === widget.widget_type);
  if (existingIdx >= 0) {
    current.widgets[existingIdx] = { ...current.widgets[existingIdx], ...widget };
    return saveLayout(user_id, org_id, client_id, page, current);
  }

  current.widgets.push(widget);
  for (const bp of ['lg', 'md', 'sm'] as const) {
    const layout = current.layouts[bp] ?? [];
    const maxY = layout.reduce((m, it) => Math.max(m, it.y + it.h), 0);
    const w = bp === 'lg' ? 6 : bp === 'md' ? 6 : 12;
    layout.push({ i: widget.id, x: 0, y: maxY, w, h: 4 });
    current.layouts[bp] = layout;
  }
  return saveLayout(user_id, org_id, client_id, page, current);
}

export async function removeWidget(
  user_id: string,
  org_id: string,
  client_id: string | null,
  page: LayoutPage,
  widget_id: string,
): Promise<DashboardConfig> {
  const current = await getLayout(user_id, org_id, page);
  current.widgets = current.widgets.filter(w => w.id !== widget_id);
  for (const bp of ['lg', 'md', 'sm'] as const) {
    if (current.layouts[bp]) {
      current.layouts[bp] = current.layouts[bp]!.filter(it => it.i !== widget_id);
    }
  }
  return saveLayout(user_id, org_id, client_id, page, current);
}

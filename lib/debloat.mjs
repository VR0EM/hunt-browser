// hb debloat on: hides Brave's extras in the hunt-browser profile only. Your normal Brave profile is never touched.
// These are Brave's own settings, so everything can still be turned back on by hand, or with: hb debloat off
const PROFILE = {
  "brave.ai_chat.show_toolbar_button": false,
  "brave.ai_chat.context_menu_enabled": false,
  "brave.ai_chat.autocomplete_provider_enabled": false,
  "brave.ai_chat.tab_organization_enabled": false,
  "brave.rewards.show_brave_rewards_button_in_location_bar": false,
  "brave.rewards.inline_tip_buttons_enabled": false,
  "brave.show_brave_rewards_button": false,
  "brave.wallet.show_wallet_icon_on_toolbar": false,
  "brave.wallet.should_show_wallet_suggestion_badge": false,
  // 1 = none: Brave no longer adds a wallet object to every page you test.
  "brave.wallet.default_wallet2": 1,
  "brave.wallet.default_solana_wallet": 1,
  "brave.wallet.default_cardano_wallet": 1,
  "brave.brave_vpn.show_button": false,
  "brave.today.opted_in": false,
  "brave.today.should_show_toolbar_button": false,
  "brave.new_tab_page.show_brave_news": false,
  "brave.new_tab_page.show_brave_vpn": false,
  "brave.new_tab_page.show_rewards": false,
  "brave.new_tab_page.show_together": false,
  "brave.new_tab_page.show_stats": false,
  "brave.new_tab_page.show_sponsored_sites": false,
  "brave.new_tab_page.show_branded_background_image": false,
  "brave.new_tab_page.show_background_image": true, // needed for the plain color below
  "brave.new_tab_page.hide_all_widgets": true,
  "brave.brave_search.show-ntp-search": false,
  "brave.new_tab_page.background": { type: "color", random: false, selected_value: "#242527" },
  "brave.always_show_bookmark_bar_on_ntp": false,
  "brave.show_side_panel_button": false,
  "brave.sidebar.sidebar_show_option": 3, // never show Brave's own icon bar; our sidebar does not need it
  "brave.playlist.enabled": false,
  "brave.email_aliases.enabled": false,
  "brave.wayback_machine_enabled": false,
  "brave.web_discovery_enabled": false,
  "brave.top_site_suggestions_enabled": false,
  "brave.brave_suggested_site_suggestions_enabled": false,
  // Do not send what you type in the address bar (often a target's URL) to a search engine.
  "search.suggest_enabled": false,
};
const BROWSER = {
  "brave.p3a.enabled": false,
  "brave.stats.reporting_enabled": false,
  "brave.default_browser_prompt_enabled": false,
};

/** Sets every value, or takes back the ones that are still ours so Brave's defaults return. */
function change(prefs, values, on) {
  for (const [name, value] of Object.entries(values)) {
    const keys = name.split("."),
      last = keys.pop();
    let at = prefs;
    for (const k of keys) at = on ? (at[k] ??= {}) : at?.[k];
    if (on) at[last] = value;
    else if (JSON.stringify(at?.[last]) === JSON.stringify(value)) delete at[last];
  }
  return prefs;
}
export const debloatProfile = (prefs, on) => change(prefs, PROFILE, on);
export const debloatBrowser = (state, on) => change(state, BROWSER, on);

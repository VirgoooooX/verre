use tauri::{Manager, Url, WebviewWindow};

pub(crate) fn attach(window: &WebviewWindow, language: &'static str) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment9, ICoreWebView2_11, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND,
    };
    use webview2_com::{
        take_pwstr, ContextMenuRequestedEventHandler, CustomItemSelectedEventHandler,
    };
    use windows_core::{w, Interface, BOOL, PWSTR};

    let app = window.app_handle().clone();
    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        let Ok(menu_api) = core.cast::<ICoreWebView2_11>() else {
            return;
        };
        let Ok(environment) = webview.environment().cast::<ICoreWebView2Environment9>() else {
            return;
        };
        let label = match language {
            "zh" => w!("用 Google 搜索"),
            "zh-Hant" => w!("使用 Google 搜尋"),
            "ja" => w!("Google で検索"),
            "ko" => w!("Google에서 검색"),
            "es" => w!("Buscar en Google"),
            "de" => w!("Mit Google suchen"),
            "fr" => w!("Rechercher sur Google"),
            _ => w!("Search with Google"),
        };
        let handler = ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let target = args.ContextMenuTarget()?;
            let mut selected = BOOL::default();
            target.HasSelection(&mut selected)?;
            if !selected.as_bool() {
                return Ok(());
            }
            let mut raw_text = PWSTR::null();
            target.SelectionText(&mut raw_text)?;
            let text = take_pwstr(raw_text);
            let query = text.trim();
            if query.is_empty() {
                return Ok(());
            }

            let mut url = Url::parse("https://www.google.com/search").expect("valid Google URL");
            url.query_pairs_mut().append_pair("q", query);
            let item = environment.CreateContextMenuItem(
                label,
                None,
                COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND,
            )?;
            let app = app.clone();
            let on_select = CustomItemSelectedEventHandler::create(Box::new(move |_, _| {
                crate::open_external(&app, &url);
                Ok(())
            }));
            let mut token = 0;
            item.add_CustomItemSelected(&on_select, &mut token)?;
            let items = args.MenuItems()?;
            let mut count = 0;
            items.Count(&mut count)?;
            items.InsertValueAtIndex(count, &item)
        }));
        let mut token = 0;
        let _ = menu_api.add_ContextMenuRequested(&handler, &mut token);
    });
}

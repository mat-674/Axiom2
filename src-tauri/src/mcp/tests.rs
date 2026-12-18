use super::{
    config::{self, Change},
    *,
};
use tempfile::tempdir;

fn revision(dir: &Path) -> String {
    config::snapshot(&config::load(dir).unwrap())["revision"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn import_selects_one_entry_preserves_fields_and_keeps_secrets_out_of_ipc() {
    let private = tempdir().unwrap();
    let shared = tempdir().unwrap();
    let selected = json!({"command":"npx","args":["-y","some-secret"],"env":{"KEY":"some-secret"},"toolExposure":{"search*":"direct"}});
    let source=json!({"mcpServers":{"one":selected,"two":{"url":"https://demo.invalid/private/some-secret?token=some-secret","headers":{"Authorization":"some-secret"}}}}).to_string();
    let shared_file = shared.path().join("mcp.json");
    fs::write(&shared_file, &source).unwrap();
    let target = private.path().join("mcp.json");
    fs::write(
        &target,
        "\u{feff}{\"preserve\":1,\"mcpServers\":{\"existing\":{\"command\":\"other\"}}}",
    )
    .unwrap();
    let view = config::snapshot(&config::load(shared.path()).unwrap());
    assert!(!view.to_string().contains("some-secret"));
    assert_eq!(view["servers"][1]["target"], "https://demo.invalid");
    let import = || Change::Import {
        name: "one".into(),
        from: revision(shared.path()),
    };
    let before = revision(private.path());
    assert!(config::apply(private.path(), &before, import(), None).is_err());
    config::apply(private.path(), &before, import(), Some(shared.path())).unwrap();
    assert!(config::apply(
        private.path(),
        &before,
        Change::Remove { name: "one".into() },
        None
    )
    .is_err());
    assert!(config::apply(
        private.path(),
        &revision(private.path()),
        import(),
        Some(shared.path())
    )
    .is_err());
    let data = config::load(private.path()).unwrap();
    assert_eq!(data["preserve"], 1);
    assert_eq!(
        data["mcpServers"],
        json!({"existing":{"command":"other"},"one":selected})
    );
    assert_eq!(fs::read_to_string(shared_file).unwrap(), source);
}

#[test]
fn local_and_http_edits_do_not_replace_neighbours() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let apply = |change| config::apply(dir, &revision(dir), change, None);
    let server = json!({"command":"codegraph", "args":["serve","--mcp"], "exposure":"direct"});
    apply(Change::Add {
        name: "graph-a".into(),
        config: server.clone(),
    })
    .unwrap();
    assert!(apply(Change::Add {
        name: "graph_a".into(),
        config: server.clone()
    })
    .is_err());
    let web =
        json!({"url":"http://127.0.0.1:8123/mcp","headers":{"Authorization":"Bearer ${TOKEN}"}});
    apply(Change::Add {
        name: "web".into(),
        config: web.clone(),
    })
    .unwrap();
    apply(Change::Enable {
        name: "graph-a".into(),
        enabled: false,
    })
    .unwrap();
    apply(Change::Exposure {
        name: "graph-a".into(),
        mode: "deferred".into(),
    })
    .unwrap();
    let view = config::snapshot(&config::load(dir).unwrap());
    let graph = &view["servers"][0];
    assert_eq!(graph["graph"], true);
    assert_eq!(graph["exposure"], "deferred");
    assert_eq!(graph["enabled"], false);
    apply(Change::Remove {
        name: "graph-a".into(),
    })
    .unwrap();
    assert_eq!(config::load(dir).unwrap()["mcpServers"], json!({"web":web}));
}

#[test]
fn protect_invalid_files_and_reject_unsafe_snippets() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let file = dir.join("mcp.json");
    let revision = revision(dir);
    for config in [
        json!({"url":"http://demo.invalid/mcp"}),
        json!({"url":"https://secret@demo.invalid/mcp"}),
        json!({"url":"https://demo.invalid","command":"node"}),
        json!({"url":"https://demo.invalid","auth":{"provider":"secret"}}),
        json!({"command":"npx","env":{"KEY":"!foo"}}),
        json!({"command":"npx","args":["a&&b"]}),
        json!({"command":"powershell.exe"}),
        json!({"type":"sse","url":"https://example.com"}),
        json!({"command":"npx","args":"bad"}),
    ] {
        assert!(config::apply(
            dir,
            &revision,
            Change::Add {
                name: "test".into(),
                config
            },
            None
        )
        .is_err());
        assert!(!file.exists());
    }
    for broken in ["{broken", "{\"mcpServers\":[]}"] {
        fs::write(&file, broken).unwrap();
        assert!(config::apply(
            dir,
            &revision,
            Change::Remove {
                name: "test".into()
            },
            None
        )
        .is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), broken);
    }
}

#[test]
fn partial_diagnostics_drop_transports_and_stderr() {
    let output = json!({"servers":[{"name":"codegraph","scope":"global","state":"connected","tools":["codegraph_explore"],"transport":"secret"},{"name":"other","scope":"project","state":"failed","error":"secret"}],"errors":["secret"]});
    let result = diagnostic(output.to_string().as_bytes()).unwrap();
    assert_eq!(result["errors"], 1);
    assert_eq!(result["servers"][0]["tools"][0], "codegraph_explore");
    assert_eq!(result["servers"][1]["project"], true);
    assert!(!result.to_string().contains("secret"));
    assert!(diagnostic(b"secret").is_err());
}

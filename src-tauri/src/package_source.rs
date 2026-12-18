//! Interpret common README snippets as data. The only output is a single Pi source;
//! no executable, flags, arbitrary hosts or local paths are forwarded from the input.
const HELP: &str =
    "Вставьте ссылку на GitHub, owner/repo, имя npm-пакета или одну команду установки.";
const REPO: &str = "Укажите репозиторий GitHub целиком, например Nutlope/hallmark. Ссылки на файлы и подкаталоги не поддерживаются.";
const NPM: &str = "Проверьте имя npm-пакета, например @scope/package@1.2.3.";

fn word(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
}

fn npm(spec: &str) -> Result<String, &'static str> {
    let name = if let Some(scoped) = spec.strip_prefix('@') {
        let (scope, name) = scoped.split_once('/').ok_or(NPM)?;
        if !word(scope) {
            return Err(NPM);
        }
        name
    } else {
        spec
    };
    if spec.len() > 240
        || !match name.split_once('@') {
            Some((base, version)) => word(base) && word(version),
            None => word(name),
        }
    {
        return Err(NPM);
    }
    Ok(format!("npm:{spec}"))
}

fn github(raw: &str) -> Result<String, &'static str> {
    let value = raw.strip_prefix("git:").unwrap_or(raw);
    let value = [
        "https://github.com/",
        "https://www.github.com/",
        "git+https://github.com/",
        "github.com/",
        "github:",
        "git@github.com:",
    ]
    .into_iter()
    .find_map(|p| value.strip_prefix(p))
    .unwrap_or(value);
    let value = match value.split_once('#') {
        Some((url, anchor)) if word(anchor) && raw.starts_with("https://") => url,
        _ => value,
    };
    let value = value
        .strip_suffix("?tab=readme-ov-file")
        .unwrap_or(value)
        .trim_end_matches('/');
    let (path, git_ref) = if let Some((path, tag)) = value.split_once("/tree/") {
        // A tree link must name just a ref, never silently install a larger subdirectory's parent.
        if tag.contains('/') {
            return Err(REPO);
        }
        (path, Some(tag))
    } else if let Some((path, tag)) = value.split_once('@') {
        (path, Some(tag))
    } else {
        (value, None)
    };
    let (owner, repo) = path.split_once('/').ok_or(REPO)?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    if !word(owner)
        || owner.len() > 39
        || owner.contains(['.', '_'])
        || owner.ends_with('-')
        || !word(repo)
        || repo.len() > 100
        || repo.ends_with('.')
        || repo.ends_with(".git")
    {
        return Err(REPO);
    }
    let mut source = format!("git:github.com/{owner}/{repo}");
    if let Some(tag) = git_ref {
        if tag.len() > 160
            || tag.contains("..")
            || !tag
                .split('/')
                .all(|s| word(s) && !s.ends_with('.') && !s.ends_with(".lock"))
        {
            return Err(REPO);
        }
        source.push('@');
        source.push_str(tag);
    }
    Ok(source)
}

pub fn normalize(input: &str) -> Result<String, &'static str> {
    let line = input.trim();
    if line.len() > 512 || line.contains(['\n', '\r', '\0']) {
        return Err(HELP);
    }
    let line = line.strip_prefix("$ ").unwrap_or(line);
    let line = line
        .strip_prefix('`')
        .and_then(|s| s.strip_suffix('`'))
        .unwrap_or(line);
    let tokens: Vec<_> = line.split_ascii_whitespace().collect();
    let (spec, git_only) = match tokens.as_slice() {
        [spec]
        | ["pi", "install", spec]
        | ["npm", "i" | "install", spec]
        | ["npm", "i" | "install", "-g" | "--global", spec]
        | ["npm", "i" | "install", spec, "-g" | "--global"]
        | ["pnpm" | "yarn" | "bun", "add", spec] => (*spec, false),
        ["git", "clone", spec] => (*spec, true),
        ["npx", "skills" | "skills@latest", "add", spec, flags @ ..]
            if flags
                .iter()
                .all(|s| matches!(*s, "-g" | "--global" | "-y" | "--yes")) =>
        {
            (*spec, true)
        }
        _ => {
            return Err(
                "Вставьте одну команду установки без дополнительных флагов или только ссылку.",
            )
        }
    };
    let spec = ['\'', '"']
        .into_iter()
        .find_map(|c| spec.strip_prefix(c)?.strip_suffix(c))
        .unwrap_or(spec);
    if git_only {
        return github(spec);
    }
    if let Some(name) = spec.strip_prefix("npm:") {
        return npm(name);
    }
    if let Some(url) = [
        "https://www.npmjs.com/package/",
        "https://npmjs.com/package/",
    ]
    .into_iter()
    .find_map(|p| spec.strip_prefix(p))
    {
        let path = url.trim_end_matches('/');
        return match path.split_once("/v/") {
            Some((name, version)) => npm(&format!("{name}@{version}")),
            None => npm(path),
        };
    }
    if spec.contains('/') && !spec.starts_with('@') {
        github(spec)
    } else {
        npm(spec)
    }
}

#[tauri::command]
pub fn parse_package(input: String) -> Result<String, String> {
    normalize(&input).map_err(str::to_owned)
}

// Previously configured Pi packages may use an HTTPS URL rather than git: notation.
pub fn configured(source: &str) -> Option<String> {
    if !(source.starts_with("npm:")
        || source.starts_with("git:github.com/")
        || source.starts_with("https://github.com/"))
        || source.contains(['#', '?'])
        || source.contains("/tree/")
        || source.contains(char::is_whitespace)
    {
        return None;
    }
    normalize(source).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guide_snippets_are_one_github_source() {
        for input in [
            "Nutlope/hallmark",
            "github.com/Nutlope/hallmark/",
            "https://github.com/Nutlope/hallmark#readme",
            "https://github.com/Nutlope/hallmark?tab=readme-ov-file#install",
            "git clone https://github.com/Nutlope/hallmark.git",
            "git@github.com:Nutlope/hallmark.git",
            "pi install git:github.com/Nutlope/hallmark",
            "npx skills add Nutlope/hallmark -g",
            "npx skills@latest add https://github.com/Nutlope/hallmark -g -y",
            "`pi install \"https://github.com/Nutlope/hallmark\"`",
        ] {
            assert_eq!(
                normalize(input).unwrap(),
                "git:github.com/Nutlope/hallmark",
                "{input}"
            );
        }
        assert_eq!(
            normalize("https://github.com/a/b/tree/v1.2").unwrap(),
            "git:github.com/a/b@v1.2"
        );
        assert_eq!(
            normalize("pi install git:github.com/a/b@ref/one").unwrap(),
            "git:github.com/a/b@ref/one"
        );
        assert_eq!(
            configured("https://github.com/a/b.git").as_deref(),
            Some("git:github.com/a/b")
        );
        assert!(configured("a/b").is_none()); // bare paths in existing settings could be local directories
    }

    #[test]
    fn npm_commands_urls_and_scopes() {
        for input in [
            "@scope/pkg@1.2.3",
            "pi install npm:@scope/pkg@1.2.3",
            "$ npm i -g @scope/pkg@1.2.3",
            "pnpm add @scope/pkg@1.2.3",
            "https://www.npmjs.com/package/@scope/pkg/v/1.2.3",
        ] {
            assert_eq!(normalize(input).unwrap(), "npm:@scope/pkg@1.2.3");
        }
        assert_eq!(normalize("pi-demo").unwrap(), "npm:pi-demo");
    }

    #[test]
    fn never_executes_commands_or_forwards_options() {
        for input in [
            "",
            "npm:../../foo",
            "npm:--global",
            "npm:test && whoami",
            "npm:bad@file:tmp",
            "npm:https://github.com/a/b",
            "file:tmp",
            "pi install npm:a --local",
            "npx evil a/b",
            "npx skills add a/b --skill only-one",
            "pi install a\npi install b",
            "a/b;bad",
            "github.com/a/b/../c",
            "https://github.com/a/b/tree/main/sub",
            "https://user@github.com/a/b",
            "https://github.com.evil/a/b",
            "git:github.com/a/b@--upload-pack",
            "a/b@../bad",
            "a/b@v1 -g",
            "a/b%2F..",
            "./package",
            "git clone /tmp/test",
            "git clone git://example.com/a/b",
            "https://example.com/a/b",
            "--version",
            "pi update",
            "$(whoami)",
        ] {
            assert!(normalize(input).is_err(), "{input}");
        }
    }
}

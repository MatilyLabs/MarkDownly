use crate::images::{PreviewImages, PREVIEW_ORIGIN};
use pulldown_cmark::{
    html, BrokenLink, CodeBlockKind, Event, LinkType, Options, Parser, Tag, TagEnd,
};
use serde::Serialize;
use std::{borrow::Cow, cell::RefCell, collections::HashMap, ops::Range, path::Path};
use tauri::Manager;

#[derive(Serialize)]
pub(crate) struct RenderedDocument {
    html: String,
    headings: Vec<Heading>,
    problems: Vec<Problem>,
}

#[derive(Serialize)]
struct Heading {
    level: u8,
    text: String,
    line: usize,
    id: String,
}

#[derive(Serialize)]
struct Problem {
    line: usize,
    column: usize,
    severity: &'static str,
    message: String,
}

#[tauri::command]
pub(crate) async fn render_document(
    text: String,
    path: Option<String>,
    app: tauri::AppHandle,
) -> RenderedDocument {
    render(
        &text,
        path.as_deref().map(Path::new),
        &app.state::<PreviewImages>(),
    )
}

fn render(text: &str, path: Option<&Path>, images: &PreviewImages) -> RenderedDocument {
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_MATH
        | Options::ENABLE_GFM;
    let lines = SourceLines::new(text);
    let mut problems = Vec::new();
    let broken_links = RefCell::new(Vec::new());
    let events = Parser::new_with_broken_link_callback(
        text,
        options,
        Some(|link: BrokenLink<'_>| {
            if matches!(link.link_type, LinkType::Reference | LinkType::Collapsed) {
                broken_links.borrow_mut().push(lines.problem(
                    link.span.start,
                    "warning",
                    format!("Missing link definition for [{}]", link.reference),
                ));
            }
            None
        }),
    )
    .into_offset_iter();
    let mut headings = Vec::new();
    let mut heading_ids = HashMap::new();
    let folder = path
        .and_then(Path::parent)
        .and_then(|parent| parent.canonicalize().ok());
    let mut output = Vec::new();
    let mut contains_html = false;
    let mut depth = 0;
    let mut mapped_block = false;
    let mut image_depth = 0;
    let mut in_indented_code = false;
    let mut nested_code_wrapper = false;
    let offsets = Utf16Offsets::new(text);
    let mut events = events.peekable();

    while let Some((mut event, range)) = events.next() {
        match &mut event {
            Event::Start(tag) => {
                if depth == 0 && can_map_block(tag) {
                    let (line, _) = lines.position(range.start);
                    output.push(Event::Html(
                        format!(
                            "<div data-source-line=\"{line}\" {}>\n",
                            offsets.attributes(&range)
                        )
                        .into(),
                    ));
                    mapped_block = true;
                } else if matches!(tag, Tag::CodeBlock(_)) {
                    output.push(Event::Html(
                        format!("<div {}>\n", offsets.attributes(&range)).into(),
                    ));
                    nested_code_wrapper = true;
                }
                depth += 1;
                match tag {
                    Tag::Heading {
                        level, id, attrs, ..
                    } => {
                        let (line, _) = lines.position(range.start);
                        let mut children = Vec::new();
                        let mut title = String::new();
                        let mut heading_images = 0;
                        while events.peek().is_some_and(|(event, _)| {
                            !matches!(event, Event::End(TagEnd::Heading(_)))
                        }) {
                            let (child, child_range) = events.next().unwrap();
                            match &child {
                                Event::Text(value)
                                | Event::Code(value)
                                | Event::InlineMath(value) => title.push_str(value),
                                Event::HardBreak | Event::SoftBreak => title.push(' '),
                                _ => {}
                            }
                            let mapped =
                                offsets.inline_open(&child, &child_range, &mut heading_images);
                            if let Some(open) = &mapped {
                                children.push(Event::InlineHtml(open.clone().into()));
                            }
                            children.push(safe_inline(
                                child,
                                child_range,
                                &lines,
                                folder.as_deref(),
                                images,
                                &mut problems,
                                &mut contains_html,
                            ));
                            if mapped.is_some() {
                                children.push(Event::InlineHtml("</span>".into()));
                            }
                        }
                        let title = title.trim().to_owned();
                        let heading_id = unique_heading_id(&title, &mut heading_ids);
                        headings.push(Heading {
                            level: *level as u8,
                            text: title,
                            line,
                            id: heading_id.clone(),
                        });
                        *id = Some(heading_id.into());
                        attrs.push(("data-source-line".into(), Some(line.to_string().into())));
                        attrs.push((
                            "data-source-start".into(),
                            Some(offsets.at(range.start).to_string().into()),
                        ));
                        attrs.push((
                            "data-source-end".into(),
                            Some(offsets.at(range.end).to_string().into()),
                        ));
                        output.push(event);
                        output.extend(children);
                        continue;
                    }
                    Tag::CodeBlock(CodeBlockKind::Indented) => in_indented_code = true,
                    Tag::CodeBlock(CodeBlockKind::Fenced(info)) => {
                        let mut code = String::new();
                        let mut code_lines = Vec::new();
                        let check_json = info
                            .split_ascii_whitespace()
                            .next()
                            .is_some_and(|word| word.eq_ignore_ascii_case("json"));
                        let mut content_end = range.start;
                        output.push(event);
                        while events.peek().is_some_and(|(event, _)| {
                            !matches!(event, Event::End(TagEnd::CodeBlock))
                        }) {
                            let (child, child_range) = events.next().unwrap();
                            if let Event::Text(value) = &child {
                                if check_json {
                                    collect_code_lines(
                                        value,
                                        child_range.start,
                                        &mut code,
                                        &mut code_lines,
                                    );
                                }
                                content_end = child_range.end;
                            }
                            output.push(child);
                        }
                        check_fence(text, &range, content_end, &lines, &mut problems);
                        if check_json {
                            check_json_code(&code, &code_lines, &lines, &mut problems);
                        }
                        continue;
                    }
                    _ => {}
                }
            }
            Event::End(end) => {
                depth -= 1;
                if *end == TagEnd::CodeBlock {
                    in_indented_code = false;
                    if nested_code_wrapper {
                        nested_code_wrapper = false;
                        output.push(event);
                        output.push(Event::Html("</div>\n".into()));
                        continue;
                    }
                }
                if depth == 0 && mapped_block {
                    output.push(event);
                    output.push(Event::Html("</div>\n".into()));
                    mapped_block = false;
                    continue;
                }
            }
            Event::Rule if depth == 0 => {
                output.push(Event::Html(
                    format!("<div {}>\n", offsets.attributes(&range)).into(),
                ));
                output.push(event);
                output.push(Event::Html("</div>\n".into()));
                continue;
            }
            _ => {}
        }
        let mapped = if in_indented_code {
            None
        } else {
            offsets.inline_open(&event, &range, &mut image_depth)
        };
        if let Some(open) = &mapped {
            output.push(Event::InlineHtml(open.clone().into()));
        }
        output.push(safe_inline(
            event,
            range,
            &lines,
            folder.as_deref(),
            images,
            &mut problems,
            &mut contains_html,
        ));
        if mapped.is_some() {
            output.push(Event::InlineHtml("</span>".into()));
        }
    }

    let mut rendered = String::new();
    html::push_html(&mut rendered, output.into_iter());
    if contains_html {
        rendered = clean_preview_html(&rendered, folder, images.clone());
    }
    problems.extend(broken_links.into_inner());
    problems.sort_by_key(|problem| (problem.line, problem.column));
    RenderedDocument {
        html: rendered,
        headings,
        problems,
    }
}

fn can_map_block(tag: &Tag<'_>) -> bool {
    matches!(
        tag,
        Tag::Paragraph
            | Tag::List(_)
            | Tag::CodeBlock(_)
            | Tag::BlockQuote(_)
            | Tag::Table(_)
            | Tag::HtmlBlock
            | Tag::FootnoteDefinition(_)
    )
}

struct Utf16Offsets(Vec<(usize, usize)>);

impl Utf16Offsets {
    fn new(text: &str) -> Self {
        let mut changes = Vec::new();
        let mut difference = 0;
        for (offset, character) in text
            .char_indices()
            .filter(|(_, character)| !character.is_ascii())
        {
            difference += character.len_utf8() - character.len_utf16();
            changes.push((offset + character.len_utf8(), difference));
        }
        Self(changes)
    }

    fn at(&self, offset: usize) -> usize {
        let preceding = self.0.partition_point(|&(byte, _)| byte <= offset);
        offset - preceding.checked_sub(1).map_or(0, |index| self.0[index].1)
    }

    fn attributes(&self, range: &Range<usize>) -> String {
        format!(
            "data-source-start=\"{}\" data-source-end=\"{}\"",
            self.at(range.start),
            self.at(range.end)
        )
    }

    fn inline_open(
        &self,
        event: &Event<'_>,
        range: &Range<usize>,
        images: &mut usize,
    ) -> Option<String> {
        match event {
            Event::Start(Tag::Image { .. }) => *images += 1,
            Event::End(TagEnd::Image) => *images -= 1,
            Event::Text(_) | Event::Code(_) | Event::InlineMath(_) | Event::DisplayMath(_)
                if *images == 0 =>
            {
                return Some(format!("<span {}>", self.attributes(range)));
            }
            _ => {}
        }
        None
    }
}

fn unique_heading_id(title: &str, ids: &mut HashMap<String, usize>) -> String {
    let slug: String = title
        .chars()
        .flat_map(char::to_lowercase)
        .filter_map(|character| match character {
            _ if character.is_alphanumeric() => Some(character),
            c if c.is_whitespace() => Some('-'),
            '-' | '_' => Some(character),
            _ => None,
        })
        .collect();
    let slug = if slug.is_empty() { "section" } else { &slug };
    let Some(mut suffix) = ids.get(slug).copied() else {
        ids.insert(slug.to_owned(), 1);
        return slug.to_owned();
    };
    loop {
        let candidate = format!("{slug}-{suffix}");
        suffix += 1;
        if !ids.contains_key(&candidate) {
            ids.insert(candidate.clone(), 1);
            ids.insert(slug.to_owned(), suffix);
            return candidate;
        }
    }
}

fn safe_inline<'a>(
    mut event: Event<'a>,
    range: Range<usize>,
    lines: &SourceLines<'_>,
    folder: Option<&Path>,
    images: &PreviewImages,
    problems: &mut Vec<Problem>,
    contains_html: &mut bool,
) -> Event<'a> {
    match &mut event {
        Event::Html(_) | Event::InlineHtml(_) => {
            *contains_html = true;
            event
        }
        Event::TaskListMarker(checked) => {
            let (line, column) = lines.position(range.start);
            let value = if *checked { " checked" } else { "" };
            Event::Html(format!(
                "<input type=\"checkbox\" data-task-line=\"{line}\" data-task-column=\"{column}\" aria-label=\"Toggle task\"{value}>"
            ).into())
        }
        Event::Start(Tag::Link { dest_url, .. }) if !allowed_link(dest_url) => {
            *dest_url = "#".into();
            event
        }
        Event::Start(Tag::Image { dest_url, .. }) => {
            match images.url(dest_url, folder) {
                Ok(image) => *dest_url = image.into(),
                Err(message) => {
                    problems.push(lines.problem(range.start, "warning", message.to_owned()));
                    *dest_url = "data:,".into();
                }
            }
            event
        }
        _ => event,
    }
}

fn clean_preview_html(
    html: &str,
    folder: Option<std::path::PathBuf>,
    images: PreviewImages,
) -> String {
    ammonia::Builder::new()
        .add_tags(["details", "summary", "section", "input"])
        .add_clean_content_tags(["iframe", "object", "svg", "math", "template"])
        .add_generic_attributes([
            "id",
            "class",
            "data-source-line",
            "data-source-start",
            "data-source-end",
        ])
        .add_tag_attributes("p", ["align"])
        .add_tag_attributes("div", ["align"])
        .add_tag_attributes("details", ["open"])
        .add_tag_attributes("mark", ["data-highlight"])
        .add_tag_attributes(
            "input",
            [
                "type",
                "checked",
                "data-task-line",
                "data-task-column",
                "aria-label",
            ],
        )
        .url_schemes(
            ["http", "https", "mailto", "data", "md-image"]
                .into_iter()
                .collect(),
        )
        .attribute_filter(move |tag, name, value| match (tag, name) {
            ("a", "href") => allowed_link(value).then_some(Cow::Borrowed(value)),
            ("mark", "data-highlight") => matches!(value, "yellow" | "green" | "blue" | "pink")
                .then_some(Cow::Borrowed(value)),
            ("img", "src") => {
                if value == "data:,"
                    || value.strip_prefix(PREVIEW_ORIGIN).is_some_and(|id| {
                        id.len() == 16 && id.bytes().all(|c| c.is_ascii_hexdigit())
                    })
                {
                    Some(Cow::Borrowed(value))
                } else {
                    images.url(value, folder.as_deref()).ok().map(Cow::Owned)
                }
            }
            (_, "class") => {
                let classes = value
                    .split_ascii_whitespace()
                    .filter(|class| {
                        (tag == "code" && class.starts_with("language-"))
                            || (tag == "span"
                                && matches!(*class, "math" | "math-inline" | "math-display"))
                            || class.starts_with("footnote-")
                            || (tag == "blockquote"
                                && matches!(
                                    *class,
                                    "markdown-alert-note"
                                        | "markdown-alert-tip"
                                        | "markdown-alert-important"
                                        | "markdown-alert-warning"
                                        | "markdown-alert-caution"
                                ))
                    })
                    .collect::<Vec<_>>()
                    .join(" ");
                (!classes.is_empty()).then_some(Cow::Owned(classes))
            }
            ("input", "type") => (value == "checkbox").then_some(Cow::Borrowed(value)),
            ("input", "data-task-line" | "data-task-column")
            | (_, "data-source-line" | "data-source-start" | "data-source-end") => value
                .parse::<usize>()
                .is_ok_and(|index| index > 0)
                .then_some(Cow::Borrowed(value)),
            _ => Some(Cow::Borrowed(value)),
        })
        .clean(html)
        .to_string()
}

fn allowed_link(url: &str) -> bool {
    let url = url.trim();
    if url.starts_with('/') || url.contains('\\') || url.chars().any(char::is_control) {
        return false;
    }
    let scheme = url.split(['/', '?', '#']).next().unwrap_or_default();
    match scheme.split_once(':') {
        Some((scheme, _)) => ["http", "https", "mailto"]
            .iter()
            .any(|trusted| scheme.eq_ignore_ascii_case(trusted)),
        None => true,
    }
}

fn check_fence(
    text: &str,
    range: &Range<usize>,
    content_end: usize,
    lines: &SourceLines<'_>,
    problems: &mut Vec<Problem>,
) {
    let block = &text[range.clone()];
    let opener = block.trim_start_matches([' ', '\t']);
    let Some(marker @ (b'`' | b'~')) = opener.bytes().next() else {
        return;
    };
    let fence_length = opener.bytes().take_while(|byte| *byte == marker).count();
    if fence_length < 3 {
        return;
    }
    // The parser's block span includes a closing fence but its text events exclude it.
    // Begin after the opener even for an otherwise empty block.
    let after_opener = block
        .find('\n')
        .map_or(range.end, |offset| range.start + offset + 1);
    let remainder = text[content_end.max(after_opener).min(range.end)..range.end]
        .trim_matches([' ', '\t', '\r', '\n', '>']);
    if remainder.len() < fence_length || !remainder.bytes().all(|byte| byte == marker) {
        problems.push(lines.problem(
            range.start,
            "warning",
            "Code fence has no closing marker".into(),
        ));
    }
}

fn collect_code_lines(value: &str, source_start: usize, code: &mut String, lines: &mut Vec<usize>) {
    let starts_line = code.is_empty() || code.ends_with('\n');
    let mut offset = source_start;
    for (index, line) in value.split_inclusive('\n').enumerate() {
        if index > 0 || starts_line {
            lines.push(offset);
        }
        offset += line.len();
    }
    code.push_str(value);
}

fn check_json_code(
    code: &str,
    code_lines: &[usize],
    lines: &SourceLines<'_>,
    problems: &mut Vec<Problem>,
) {
    if code.trim().is_empty() {
        return;
    }
    if let Err(error) = serde_json::from_str::<serde::de::IgnoredAny>(code) {
        let code_line = error.line().saturating_sub(1);
        if let Some(source_start) = code_lines.get(code_line) {
            let (line, start_column) = lines.position(*source_start);
            let content = code.lines().nth(code_line).unwrap_or_default();
            let column = content
                .char_indices()
                .take_while(|(index, _)| *index < error.column().saturating_sub(1))
                .count()
                + start_column;
            let message = error.to_string();
            let message = message
                .split_once(" at line ")
                .map_or(message.as_str(), |(message, _)| message);
            problems.push(Problem {
                line,
                column,
                severity: "error",
                message: format!("JSON: {message}"),
            });
        }
    }
}

struct SourceLines<'a> {
    text: &'a str,
    starts: Vec<usize>,
}

impl<'a> SourceLines<'a> {
    fn new(text: &'a str) -> Self {
        let mut starts = vec![0];
        starts.extend(text.match_indices('\n').map(|(offset, _)| offset + 1));
        Self { text, starts }
    }

    fn position(&self, offset: usize) -> (usize, usize) {
        let line = self.starts.partition_point(|start| *start <= offset);
        let column = self.text[self.starts[line - 1]..offset].chars().count() + 1;
        (line, column)
    }

    fn problem(&self, offset: usize, severity: &'static str, message: String) -> Problem {
        let (line, column) = self.position(offset);
        Problem {
            line,
            column,
            severity,
            message,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{render as render_with_images, *};

    fn render(text: &str, path: Option<&Path>) -> RenderedDocument {
        render_with_images(text, path, &PreviewImages::default())
    }

    #[test]
    fn preview_maps_rendered_text_to_utf16_source_ranges() {
        let text = "# 🌙 Moon\n\nHello **world**\n\n- first\n- second\n\n<ins>raw</ins> text";
        let html = render(text, None).html;
        for word in ["🌙 Moon", "world", "second", "raw"] {
            let byte = text.find(word).unwrap();
            let from = text[..byte].encode_utf16().count();
            let to = from + word.encode_utf16().count();
            assert!(
                html.contains(&format!(
                    "data-source-start=\"{from}\" data-source-end=\"{to}\">{word}</span>"
                )),
                "{html}"
            );
        }
    }

    #[test]
    fn preserves_inline_formatting_and_supported_highlight_colors() {
        let rendered = render(
            r#"H<sub>2</sub>O and x<sup>2</sup> with <u>underline</u>, <mark data-highlight="blue">blue</mark>, and <mark data-highlight="invalid" style="color:red">default</mark>."#,
            None,
        );
        assert!(rendered.html.contains("<sub><span data-source-start="));
        assert!(rendered.html.contains(">2</span></sub>"));
        assert!(rendered.html.contains("<sup><span data-source-start="));
        assert!(rendered.html.contains(">2</span></sup>"));
        assert!(rendered.html.contains(">underline</span></u>"));
        assert!(rendered
            .html
            .contains(r#"<mark data-highlight="blue"><span data-source-start="#));
        assert!(rendered.html.contains(">blue</span></mark>"));
        assert!(rendered.html.contains("<mark><span data-source-start="));
        assert!(!rendered.html.contains("invalid"));
        assert!(!rendered.html.contains("style="));
    }

    #[test]
    fn preserves_inline_and_display_math_in_documents_with_html() {
        let rendered = render(
            "<p>Notes</p>\n\nInline $x^2$.\n\n$$\n\\Gamma(z) = \\int_0^\\infty t^{z-1} e^{-t} dt\n$$\n",
            None,
        );
        assert!(rendered
            .html
            .contains(r#"<span class="math math-inline">x^2</span>"#));
        assert!(rendered
            .html
            .contains(r#"<span class="math math-display">"#));
        assert!(rendered.html.contains(r#"\Gamma(z) = \int_0^\infty"#));
    }

    #[test]
    fn preview_preserves_markdown_and_tracks_original_source_lines() {
        let rendered = render(
            "# Field *notes*\n\n[Jump](#field-notes)\n\n- [x] Test\n\n# Field notes\n",
            None,
        );
        assert_eq!(rendered.headings[0].text, "Field notes");
        assert_eq!(rendered.headings[1].id, "field-notes-1");
        assert_eq!(rendered.headings[1].line, 7);
        assert!(rendered.html.contains("data-source-line=\"5\""));
        assert!(rendered.html.contains("type=\"checkbox\""));
        assert!(rendered
            .html
            .contains("data-task-line=\"5\" data-task-column=\"3\""));
        assert!(rendered.html.contains("href=\"#field-notes\""));
    }

    #[test]
    fn json_error_uses_document_line_and_closed_fences_do_not_warn() {
        let rendered = render(
            "# Notes\n\n```json\n{\n  \"offline\": true\n  \"retries\": 3\n}\n```\n",
            None,
        );
        assert_eq!(rendered.problems.len(), 1, "{}", rendered.html);
        assert_eq!(rendered.problems[0].severity, "error");
        assert_eq!(rendered.problems[0].line, 6);
        assert_eq!(rendered.problems[0].column, 3);
        assert!(rendered.html.contains("class=\"language-json\""));
    }

    #[test]
    fn handles_empty_nested_and_unclosed_fences() {
        assert!(render("```\n```\n\n> ~~~\n> Test\n> ~~~\n", None)
            .problems
            .is_empty());
        assert_eq!(render("```bash\necho test", None).problems.len(), 1);
        assert_eq!(render("```bash", None).problems.len(), 1);
    }

    #[test]
    fn blocks_active_html_and_unsafe_destinations() {
        let rendered = render(
            "<script>alert(1)</script>\n\n[bad](JaVaScRiPt:alert%281%29)\n\n![bad](http://example.test/image.png)\n\n<img src=\"https://example.org/icon.svg\" onerror=\"alert(1)\"><iframe src=\"https://example.org/\"></iframe>",
            None,
        );
        assert!(!rendered.html.contains("<script>"));
        assert!(!rendered.html.contains("JaVaScRiPt"));
        assert!(!rendered.html.contains("example.test"));
        assert!(!rendered.html.contains("onerror"));
        assert!(!rendered.html.contains("<iframe"));
        assert!(rendered.html.contains("https://example.org/icon.svg"));
        assert_eq!(rendered.problems.len(), 1);
    }

    #[test]
    fn readme_html_resolves_local_svg_and_preserves_badges_and_tasks() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("banner.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="5"/>"#,
        )
        .unwrap();
        let rendered = render(
            "<p align=\"center\"><img src=\"banner.svg\" alt=\"Banner\" width=\"100%\"></p>\n\n![Badge](https://example.org/badge.svg)\n\n- [X] Done\n- Normal bullet\n",
            Some(&root.path().join("README.md")),
        );
        assert!(
            rendered
                .html
                .contains(&format!(r#"<p align="center"><img src="{PREVIEW_ORIGIN}"#)),
            "{}",
            rendered.html
        );
        assert!(rendered.html.contains(r#"width="100%""#));
        assert!(rendered.html.contains("https://example.org/badge.svg"));
        assert!(rendered
            .html
            .contains(r#"data-task-line="5" data-task-column="3""#));
        assert!(rendered.html.contains(" checked"));
        assert!(rendered.html.contains(">Normal bullet</span></li>"));
        assert!(rendered.problems.is_empty());
    }
}

# MarkDownly | Desktop Markdown Editor and Viewer

MarkDownly is a lightweight desktop Markdown editor and viewer built with Tauri for Windows, macOS, and Linux. Open `.md` files, edit them with a live side-by-side preview, and export the rendered document to PDF. Your Markdown files are edited and saved on your computer.

[Downloads and release notes](https://github.com/MatilyLabs/MarkDownly/releases/latest) · [Report a bug](https://github.com/MatilyLabs/MarkDownly/issues/new)

## Platforms

| Platform | Release status |
| --- | --- |
| Windows x64 | Installer available in [Releases](https://github.com/MatilyLabs/MarkDownly/releases/latest) |
| macOS (Intel and Apple silicon) | Packaging configured. Builds and verification pending |
| Linux | Packaging and verification pending |

## Install on Windows

1. Download the Windows x64 setup file from [Releases](https://github.com/MatilyLabs/MarkDownly/releases/latest).
2. Run the installer.
3. Open a Markdown file from Explorer, or launch MarkDownly and choose **File → Open Markdown Files**.

Choose **About → Make MarkDownly default** to open Windows Default Apps. Select MarkDownly for `.md` files to open them directly from Explorer.

## Read and edit Markdown

- **Live preview.** Switch between Code, Split, and Preview. Starting with v0.2.14, double-click preview text in Split view to highlight its Markdown source.
- **Document tabs.** Open multiple Markdown files and switch between them with separate edits and undo history.
- **Technical writing.** Preview syntax-highlighted code, KaTeX equations, Mermaid diagrams, GitHub-style callouts, tables, and task lists.
- **Local links and images.** Follow relative links between Markdown files. Add images from a file, clipboard, or URL.
- **PDF export.** Export the rendered preview as a PDF without editor controls.

## Common questions

### How do I open an MD file on Windows?

In Explorer, right-click the `.md` file and choose **Open with → MarkDownly**. You can also drag it into the app. If you select MarkDownly as your default Markdown app, double-clicking a file opens it in MarkDownly.

### How do I convert Markdown to PDF?

On Windows, open the Markdown file, then click **Export PDF** in Preview or press **Ctrl+P**. Choose where to save the PDF. MarkDownly exports the rendered document, including supported equations and diagrams.

### Can I use MarkDownly offline?

Yes. You can read, edit, and save local Markdown files offline. The app uses the internet to load remote images, check for updates, and retrieve the GitHub star count.

### How do I check for updates?

Open **About → Check for updates**. MarkDownly verifies the signature on an update before installing it. Release downloads and the update feed are available to people who can access this repository.

## Contributors

[Ripon C. Malo](https://github.com/riponcm) developed and maintains MarkDownly at [Matily.org](https://matily.org).

## License

MarkDownly is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for project attribution.

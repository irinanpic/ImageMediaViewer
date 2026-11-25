pub mod manifest;
pub mod extractor;
pub mod raw_extractor;
pub mod runtime;
pub mod format;

pub use format::{FormatPluginRegistry, ImageFormatPlugin, ReloadResult};
pub use manifest::{ExtractorConfig, InstalledPluginInfo, PluginActionCommand, PluginActionDefinition, PluginManifest};
pub use raw_extractor::{extract_raw_preview_and_exif, RawExtractionResult, MAX_RAW_FILE_SIZE, RAW_EXTENSIONS};
pub use runtime::{
    compare_natural, compute_natural_sort_key, discover_plugins, get_plugin_search_dirs,
    normalize_archive_inner_path, split_archive_virtual_path, ArchiveEntryMeta, ArchivePlugin,
    BuiltinRawFormatPlugin, BuiltinZipArchivePlugin, DynamicFormatPlugin,
    ExternalCliArchivePlugin,
};

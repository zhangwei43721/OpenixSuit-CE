use super::absolute_path;
use clap::{Args, Subcommand};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;

#[derive(Args, Serialize)]
pub(super) struct Scope {
    #[arg(long)]
    workspace_id: Option<String>,
    #[arg(long)]
    profile_id: Option<String>,
    #[arg(long)]
    channel: Option<String>,
    /// Match part of the filename
    #[arg(long)]
    file_name: Option<String>,
    /// Start and end of the selected time interval (Unix milliseconds)
    #[arg(long)]
    from_ms: Option<u64>,
    #[arg(long)]
    to_ms: Option<u64>,
}

#[derive(Args, Serialize)]
pub(super) struct Ownership {
    #[arg(long)]
    workspace_id: Option<String>,
    #[arg(long)]
    profile_id: Option<String>,
    #[arg(long)]
    channel: Option<String>,
}

#[derive(Subcommand)]
pub(super) enum HistoryCommand {
    /// List files, including their ownership, path and capture state
    List {
        #[command(flatten)]
        scope: Scope,
    },
    /// Search complete files; pass the returned cursor to continue
    Search {
        query: String,
        #[command(flatten)]
        scope: Scope,
        #[arg(long="path", value_parser=absolute_path)]
        paths: Vec<PathBuf>,
        #[arg(long, default_value_t = 2)]
        before: usize,
        #[arg(long, default_value_t = 2)]
        after: usize,
        #[arg(long, default_value_t = 30)]
        limit: usize,
        /// JSON cursor from the preceding search with the same scope
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Read a bounded page by byte offset. Defaults to the end of the file
    Read {
        #[arg(value_parser=absolute_path)]
        path: PathBuf,
        #[arg(long)]
        offset: Option<u64>,
        #[arg(long,value_parser=["around","before","after"],default_value="before")]
        direction: String,
        #[arg(long, default_value_t = 150)]
        limit: usize,
    },
    /// Find the nearest desktop receive timestamp in a captured file
    Locate {
        #[arg(value_parser=absolute_path)]
        path: PathBuf,
        time_ms: i64,
    },
    /// Copy local .log or .txt files into the configured directory
    Import {
        #[arg(required=true, value_parser=absolute_path)]
        paths: Vec<PathBuf>,
        #[command(flatten)]
        origin: Ownership,
    },
    /// Set ownership on selected historical files
    Assign {
        #[arg(required=true, value_parser=absolute_path)]
        paths: Vec<PathBuf>,
        #[command(flatten)]
        origin: Ownership,
    },
    /// Delete selected historical files (active captures are protected)
    Delete {
        #[arg(required=true, value_parser=absolute_path)]
        paths: Vec<PathBuf>,
    },
    /// Move selected files. --directory also redirects ongoing and future captures
    Migrate {
        #[arg(long, value_parser=absolute_path)]
        directory: Option<PathBuf>,
        #[arg(required_unless_present="directory",value_parser=absolute_path)]
        paths: Vec<PathBuf>,
    },
    /// Reveal a file or open the current log directory in the system file manager
    Reveal {
        #[arg(value_parser=absolute_path)]
        path: Option<PathBuf>,
    },
}

impl HistoryCommand {
    pub(super) fn request(self) -> Result<Value, String> {
        Ok(match self {
            Self::List { scope } => {
                let mut request = json!(scope);
                request["action"] = json!("list");
                request
            }
            Self::Search {
                scope,
                query,
                paths,
                before,
                after,
                limit,
                cursor,
            } => {
                let mut request = json!(scope);
                request["action"] = json!("search");
                request["query"] = json!(query);
                request["before"] = json!(before);
                request["after"] = json!(after);
                request["limit"] = json!(limit);
                if !paths.is_empty() {
                    request["paths"] = json!(paths);
                }
                if let Some(cursor) = cursor {
                    request["cursor"] = serde_json::from_str(&cursor)
                        .map_err(|e| format!("Invalid cursor: {e}"))?;
                }
                request
            }
            Self::Read {
                path,
                offset,
                direction,
                limit,
            } => {
                json!({"action":"read","path":path,"offset":offset,"direction":direction,"limit":limit})
            }
            Self::Locate { path, time_ms } => {
                json!({"action":"locate","path":path,"time_ms":time_ms})
            }
            Self::Import { paths, origin } => {
                json!({"action":"import","paths":paths,"origin":origin})
            }
            Self::Assign { paths, origin } => {
                json!({"action":"assign","paths":paths,"origin":origin})
            }
            Self::Delete { paths } => json!({"action":"delete","paths":paths}),
            Self::Reveal { path } => json!({"action":"reveal","path":path}),
            Self::Migrate { directory, paths } => {
                let mut request = json!({"action":"migrate","paths":paths});
                if let Some(dir) = directory {
                    request["directory"] = json!(dir);
                }
                request
            }
        })
    }
}

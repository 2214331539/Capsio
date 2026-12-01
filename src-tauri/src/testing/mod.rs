//! In-crate test suites, command-registry checks, shared path fixtures, and
//! opt-in debug-only native smoke harnesses.

#[cfg(test)]
pub(crate) mod command_registry;
#[cfg(test)]
pub(crate) mod ipc_smoke;
#[cfg(debug_assertions)]
pub(crate) mod literature_smoke;
#[cfg(test)]
pub(crate) mod path_cases;

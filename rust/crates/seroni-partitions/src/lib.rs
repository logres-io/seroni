//! Managed PostgreSQL range partitions (`docs/contracts/partitions.md`).

mod bounds;
mod manager;

pub use bounds::{
    Interval, PartitionKey, id_bound, id_range, lock_key, parse_partition_name, partition_name,
};
pub use manager::{
    MODULE_ID, ManagedTable, PartitionError, PartitionInfo, PartitionManager, PassSummary,
    PassTrigger, migration_set,
};

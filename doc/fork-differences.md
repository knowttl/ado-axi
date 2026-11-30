# Maintained fork

This repository is maintained independently from [jeffreyhaen/ado-axi](https://github.com/jeffreyhaen/ado-axi), from which it was forked.
It retains the upstream Azure DevOps CLI and builds on it; the upstream project may evolve independently.

Changes in this fork since the common ancestor include:

- Dedicated write commands require `ADO_AXI_WRITES=1` and include guards for destructive operations.
- Raw `api` passthrough that sends writes as freely as reads.
  `ADO_AXI_READ_ONLY=1` refuses Azure DevOps writes through raw `api` and dedicated commands, as well as `config init` and `config add`.
- Boards queries and classification reads, bounded audit reads with secret masking, and work-item attachments.
- Pipeline, repository, policy, and wiki administration, plus artifact downloads and Classic releases.
- Raw API pagination, file input, and HEAD requests.

See the [installation instructions](https://github.com/knowttl/ado-axi/blob/main/README.md#install) to install or update the maintained fork, or invoke it once.
Its releases and issue tracker are maintained in [knowttl/ado-axi](https://github.com/knowttl/ado-axi).

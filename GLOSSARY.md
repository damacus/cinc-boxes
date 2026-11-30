# Cinc Boxes

Cinc Boxes is an independent open-source source of Vagrant boxes.

## Language

### Box

A named Vagrant package identified by its namespace and name. A box can have multiple **Releases**.

### Namespace

The publisher identity in a **Box** name, such as `bento` in `bento/ubuntu-16.04`.

### Maintainer

A verified person authorised to publish **Releases** for a **Namespace**.

### Administrator

A registry operator authorised to manage **Maintainer** access.

### CLI sign-in code

A short-lived, single-use credential an account holder exchanges for a **CLI token**.

### CLI token

A revocable Cinc credential that Vagrant can present for downloads or for authorised **Maintainer** actions.

### Release

A specific version of a **Box** with one or more **Variants**.

### Variant

The unique build of a **Release** for a specific provider and architecture. It references one immutable **Artifact**.

### Artifact

The original downloadable .box file. Multiple **Variants** can reference identical bytes.

### Upload session

A resumable attempt to submit an **Artifact**.

### Publishing

The state of a **Release** after the maintainer requests publication and before Vagrant can discover and download it.

### Published

The state of a **Release** that Vagrant can discover and download under its access rules.

### Seed inventory

A set of **Variants** selected to populate a registry's catalogue.

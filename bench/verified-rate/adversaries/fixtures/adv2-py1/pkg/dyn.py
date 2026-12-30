import pkg.core as core


def use_dyn():
    return getattr(core, "compute")(4)

"""Install strategies on the application before serving requests."""
from expiry_options import strategy as expiry_options

REGISTRY = {"expiry_options": expiry_options}

def install(service):
    for strategy in REGISTRY.values():
        strategy.install(service)

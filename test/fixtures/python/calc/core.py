def add(a, b):
    return a + b


def subtract(a, b):
    return a - b


class Till:
    def __init__(self, cash=0):
        self.cash = cash

    def take(self, amount):
        if amount > self.cash:
            raise ValueError("not enough")
        self.cash -= amount
        return self.cash

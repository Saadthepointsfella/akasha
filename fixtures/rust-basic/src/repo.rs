use crate::models::{Order, User};

pub struct UserRepo {
    users: Vec<User>,
}

impl UserRepo {
    pub fn new() -> Self {
        Self { users: Vec::new() }
    }

    pub fn add(&mut self, user: User) {
        self.users.push(user);
    }

    pub fn find(&self, id: u64) -> Option<&User> {
        self.users.iter().find(|u| u.id == id)
    }

    pub fn active_count(&self) -> usize {
        self.users.iter().filter(|u| u.active).count()
    }
}

impl Default for UserRepo {
    fn default() -> Self {
        Self::new()
    }
}

pub struct OrderRepo {
    orders: Vec<Order>,
}

impl OrderRepo {
    pub fn new() -> Self {
        Self { orders: Vec::new() }
    }

    pub fn record(&mut self, order: Order) {
        self.orders.push(order);
    }

    pub fn for_user(&self, user: &User) -> Vec<&Order> {
        self.orders.iter().filter(|o| o.user_id == user.id).collect()
    }
}

impl Default for OrderRepo {
    fn default() -> Self {
        Self::new()
    }
}
